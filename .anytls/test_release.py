"""Offline checks for overlay drift and publication boundaries; no app or network access."""
import copy
import hashlib
import json
import os
from pathlib import Path
from subprocess import CompletedProcess
import tempfile
import unittest
from unittest.mock import patch

import overlay
import release


class ReleaseTests(unittest.TestCase):
    def test_core_revisions_do_not_relax_upstream_app_selection(self):
        for tag in ('v1.19.34', 'v1.19.34-r1', 'v1.19.34-r12'):
            item = {'tag_name': tag, 'draft': False, 'prerelease': False}
            self.assertEqual(release.stable_tag(item, core=True), tag)
            if '-r' in tag:
                with self.assertRaises(ValueError):
                    release.stable_tag(item)
        for tag in ('alpha', 'v1.19.34-beta', 'v1.19.34-r0', 'v1.19.34-r01',
                    'v1.19.34-r1/other', 'v1.19.34-r1\n'):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                release.stable_tag({'tag_name': tag, 'draft': False, 'prerelease': False}, core=True)
        for field in ('draft', 'prerelease'):
            with self.assertRaises(ValueError):
                release.stable_tag({'tag_name': 'v1.19.34-r1', 'draft': False,
                                    'prerelease': False, field: True}, core=True)

    def test_core_revision_maps_to_the_existing_single_revision_package_format(self):
        for core_tag, base, revision in (('v1.19.34', 'v1.19.34', 0),
                                         ('v1.19.34-r1', 'v1.19.34', 1),
                                         ('v1.19.34-r2', 'v1.19.34', 2),
                                         ('v1.19.35-r1', 'v1.19.35', 1)):
            expected = release.FORK_REVISION + revision
            self.assertEqual(release.release_identity('v2.0.5', core_tag), {
                'release_tag': f'v2.0.5-anytls-{base}-r{expected}',
                'fork_revision': release.FORK_REVISION, 'core_base_tag': base,
                'core_revision': revision, 'package_revision': expected,
            })

    def test_published_identity_accepts_legacy_metadata_but_rejects_revision_collisions(self):
        info = {'app_tag': 'v2.0.5', 'core_tag': 'v1.19.34-r1', 'core_sha': 'core',
                **release.release_identity('v2.0.5', 'v1.19.34-r1')}
        release.verify_release_identity(info, 'v2.0.5', 'v1.19.34-r1', 'core')
        for field in ('core_base_tag', 'core_revision', 'package_revision', 'core_sha'):
            with self.subTest(field=field), self.assertRaises(ValueError):
                release.verify_release_identity(dict(info, **{field: 'wrong'}),
                                                'v2.0.5', 'v1.19.34-r1', 'core')
        legacy = {'app_tag': 'v2.0.5', 'core_tag': 'v1.19.34', 'core_sha': 'core',
                  'release_tag': f'v2.0.5-anytls-v1.19.34-r{release.FORK_REVISION}',
                  'fork_revision': release.FORK_REVISION}
        release.verify_release_identity(legacy, 'v2.0.5', 'v1.19.34', 'core')
        with patch('release.FORK_REVISION', release.FORK_REVISION + 1):
            self.assertEqual(release.release_identity('v2.0.5', 'v1.19.34')['release_tag'],
                             info['release_tag'])
            with self.assertRaisesRegex(ValueError, 'different app/core revision'):
                release.verify_release_identity(info, 'v2.0.5', 'v1.19.34', 'core')

    def test_checksums_include_the_sidecars_requested_by_installed_clients(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            names = release.installers('2.0.4')
            inputs = names | {'build-info.json', 'latest.yml'}
            for name in inputs:
                (directory / name).write_bytes(('fixture: ' + name).encode())
            release.write_checksums(directory)
            sidecars = {name + '.sha256' for name in names}
            self.assertEqual({p.name for p in directory.iterdir()}, inputs | sidecars | {'checksums.sha256'})
            manifest = dict(line.split(maxsplit=1)[::-1]
                            for line in (directory / 'checksums.sha256').read_text().splitlines())
            self.assertEqual(set(manifest), inputs | sidecars)
            for name in inputs | sidecars:
                self.assertEqual(manifest[name], hashlib.sha256((directory / name).read_bytes()).hexdigest())
            for name in names:
                self.assertEqual((directory / (name + '.sha256')).read_text().strip().split()[0], manifest[name])

    def test_release_lookup_reads_drafts_and_public_releases_by_id(self):
        lookup = CompletedProcess([], 0, json.dumps({
            'apiUrl': 'https://api.github.com/repos/owner/repo/releases/123'
        }), '')
        for draft in (True, False):
            expected = {'id': 123, 'draft': draft}
            with patch('release.subprocess.run', return_value=lookup), patch('release.api', return_value=expected) as api:
                self.assertEqual(release.release_for_tag('owner/repo', 'v1.0.0'), expected)
                api.assert_called_once_with('repos/owner/repo/releases/123')

    def test_only_a_missing_tag_is_treated_as_no_release(self):
        with patch('release.subprocess.run', return_value=CompletedProcess([], 1, '', 'release not found\n')), patch('release.api') as api:
            self.assertIsNone(release.release_for_tag('owner/repo', 'missing'))
            api.assert_not_called()
        with patch('release.subprocess.run', return_value=CompletedProcess([], 1, '', 'HTTP 502: Bad Gateway')):
            with self.assertRaises(RuntimeError):
                release.release_for_tag('owner/repo', 'v1.0.0')
        lookup = CompletedProcess([], 0, json.dumps({
            'apiUrl': 'https://api.github.com/repos/owner/repo/releases/123'
        }), '')
        with patch('release.subprocess.run', return_value=lookup), patch('release.api', return_value=None):
            with self.assertRaises(RuntimeError):
                release.release_for_tag('owner/repo', 'v1.0.0')
        with patch('release.subprocess.run', return_value=lookup), patch('release.api', side_effect=RuntimeError('network failure')):
            with self.assertRaisesRegex(RuntimeError, 'network failure'):
                release.release_for_tag('owner/repo', 'v1.0.0')

    def verify_sources(self, extra):
        files = {name: new for name, _, new, _ in overlay.LITERALS}
        files.update(extra)
        tracked = '\0'.join(files).encode()
        with patch('overlay.subprocess.check_output', return_value=tracked), patch.object(
            Path, 'read_text', lambda path, **_: files[path.as_posix().removeprefix('source/')]
        ):
            overlay.verify_download_sources('source')

    def test_literals_ignore_layout_but_require_the_exact_count(self):
        for text in ("open('old')", "Link(target: 'old')"):
            self.assertIn("'new'", overlay.replace_literal(text, "'old'", "'new'", 1))
        for text in ('missing', 'old old', 'old new'):
            with self.assertRaises(ValueError):
                overlay.replace_literal(text, 'old', 'new', 1)

    def test_new_source_file_cannot_restore_an_official_download(self):
        for url in ('https://github.com/MetaCubeX/mihomo/releases/latest/download/core.gz',
                    'https://api.github.com/repos/mihomo-party-org/clash-party/releases/latest',
                    "getTags('MetaCubeX', 'mihomo')"):
            with self.assertRaises(ValueError):
                self.verify_sources({'src/main/new-download.ts': url})

    def test_model_data_and_unused_release_note_helpers_are_narrow_exceptions(self):
        self.verify_sources({name: '\n'.join(repr(url) for url in urls)
                             for name, urls in overlay.ALLOWED_REFERENCES.items()})
        self.verify_sources({'scripts/new-data.mjs':
                             'https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/geoip.dat'})
        model = overlay.ALLOWED_REFERENCES['src/main/core/smartModel.ts'][0]
        for name, url in (('src/main/new-download.ts', model),
                          ('src/main/core/smartModel.ts', model + '-core')):
            with self.assertRaises(ValueError):
                self.verify_sources({name: repr(url)})

    def test_failed_tag_cannot_reuse_an_old_recipe(self):
        info = {'app_tag': 'v2.0.3', 'core_tag': 'v1.19.32', 'core_sha': 'core',
                'recipe_sha256': 'current', **release.release_identity('v2.0.3', 'v1.19.32')}
        with patch('release.recipe_sha256', return_value='current'):
            release.verify_source_info(info, 'v2.0.3', 'v1.19.32', 'core')
            for key in ('app_tag', 'core_sha', 'recipe_sha256'):
                with self.assertRaises(ValueError):
                    release.verify_source_info(dict(info, **{key: 'old'}), 'v2.0.3', 'v1.19.32', 'core')

    def test_prepare_skips_only_the_matching_published_core_and_revision(self):
        names = release.installers('2.0.4')
        current = {'draft': False, 'prerelease': False, 'assets': [
            {'name': name, 'size': 1, 'state': 'uploaded'}
            for name in names | {name + '.sha256' for name in names} | release.METADATA
        ]}
        for core_tag in ('v1.19.34', 'v1.19.34-r1'):
            identity = release.release_identity('v2.0.4', core_tag)
            tag = identity['release_tag']
            info = {'app_tag': 'v2.0.4', 'core_tag': core_tag, 'core_sha': 'core', **identity}
            responses = {
                f'repos/{release.UPSTREAM}/releases/latest': {'tag_name': 'v2.0.4', 'draft': False, 'prerelease': False},
                f'repos/{release.CORE}/releases/latest': {'tag_name': core_tag, 'draft': False, 'prerelease': False},
                f'repos/{release.CORE}/git/ref/tags/{core_tag}': {'object': {'type': 'commit', 'sha': 'core'}},
                f'repos/owner/repo/releases/tags/{tag}': current,
            }
            with patch.dict(os.environ, {'GITHUB_REPOSITORY': 'owner/repo'}), patch(
                'release.api', side_effect=lambda path: responses[path]
            ) as api, patch('release.run', return_value=json.dumps(info)) as run, patch('release.output') as output:
                release.prepare()
                self.assertEqual(api.call_args_list[-1].args[0], f'repos/owner/repo/releases/tags/{tag}')
                output.assert_called_once_with(build='false')
                run.assert_called_once_with('gh', 'release', 'download', tag, '--repo', 'owner/repo',
                                            '--pattern', 'build-info.json', '--output', '-')
                output.reset_mock()
                run.return_value = json.dumps(dict(info, core_sha='different'))
                with self.assertRaisesRegex(ValueError, 'different app/core revision'):
                    release.prepare()
                output.assert_not_called()

    def test_publication_requires_all_fifteen_uploaded_nonempty_assets(self):
        names = release.installers('2.0.3')
        good = {'draft': True, 'prerelease': False, 'assets': [
            {'name': name, 'size': 1, 'state': 'uploaded'}
            for name in names | {name + '.sha256' for name in names} | release.METADATA
        ]}
        self.assertEqual(len(good['assets']), 15)
        release.verify_release_assets(good, '2.0.3', draft=True)
        mutations = ('missing', 'extra', 'empty', 'pending', 'published')
        for mutation in mutations:
            bad = copy.deepcopy(good)
            if mutation == 'missing':
                bad['assets'].pop()
            elif mutation == 'extra':
                bad['assets'].append({'name': 'portable.zip', 'size': 1, 'state': 'uploaded'})
            elif mutation == 'empty':
                bad['assets'][0]['size'] = 0
            elif mutation == 'pending':
                bad['assets'][0]['state'] = 'new'
            else:
                bad['draft'] = False
            with self.assertRaises(ValueError):
                release.verify_release_assets(bad, '2.0.3', draft=True)

    def test_each_build_must_bind_the_expected_core_and_source(self):
        info = {'core_tag': 'v1.19.32', 'source_commit': 'source'}
        builds = []
        for name, target in release.BUILD_CORES.items():
            extension = 'zip' if target.startswith('windows') else 'gz'
            builds.append({'build': name, 'asset': f'mihomo-{target}-v1.19.32.{extension}',
                           'repository': release.CORE, 'tag': 'v1.19.32', 'source_commit': 'source',
                           'sha256': 'a' * 64})
        assets = {build['asset']: 'sha256:' + build['sha256'] for build in builds}
        release.verify_builds(builds, info, assets)
        for key in ('build', 'asset', 'repository', 'tag', 'source_commit', 'sha256'):
            bad = copy.deepcopy(builds)
            bad[0][key] = 'wrong'
            with self.assertRaises(ValueError):
                release.verify_builds(bad, info, assets)


if __name__ == '__main__':
    unittest.main()
