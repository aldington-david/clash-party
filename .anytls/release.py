"""Track upstream stable app/core releases, preserve patched source tags, publish atomically."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from overlay import apply as apply_overlay, verify_download_sources

ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = 'mihomo-party-org/clash-party'
CORE = 'aldington-david/mihomo'
FORK_REVISION = 5
BUILD_CORES = {
    'linux-amd64': 'linux-amd64-compatible',
    'linux-arm64': 'linux-arm64',
    'macos-arm64': 'darwin-arm64',
    'macos-x64': 'darwin-amd64-compatible',
    'win7-x64': 'windows-amd64-compatible-go120',
    'windows-x64': 'windows-amd64-compatible',
}
METADATA = {'build-info.json', 'latest.yml', 'checksums.sha256'}


def run(*args, cwd=ROOT):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def api(path):
    request = Request('https://api.github.com/' + path, headers={
        'Accept': 'application/vnd.github+json',
        'Authorization': 'Bearer ' + os.environ['GH_TOKEN'],
        'X-GitHub-Api-Version': '2022-11-28',
    })
    try:
        with urlopen(request, timeout=30) as response:
            return json.load(response)
    except HTTPError as error:
        if error.code == 404:
            return None
        raise


def release_for_tag(repository, tag):
    lookup = subprocess.run(['gh', 'release', 'view', tag, '--repo', repository, '--json', 'apiUrl'],
                            capture_output=True, text=True, encoding='utf-8')
    if lookup.returncode:
        if lookup.stderr.strip() == 'release not found':
            return None
        raise RuntimeError('Release lookup failed: ' + lookup.stderr.strip())
    url = json.loads(lookup.stdout)['apiUrl']
    if not re.fullmatch(r'https://api\.github\.com/repos/' + re.escape(repository) + r'/releases/\d+', url):
        raise ValueError('Unexpected release API URL')
    result = api(url.removeprefix('https://api.github.com/'))
    if result is None:
        raise RuntimeError('Resolved release ID is no longer available')
    return result


def core_version(tag):
    match = re.fullmatch(r'(v\d+\.\d+\.\d+)(?:-r([1-9]\d*))?', tag)
    if not match:
        raise ValueError(f'Unexpected stable core version: {tag}')
    return match[1], int(match[2] or 0)


def stable_tag(release, *, core=False):
    if not release or release['draft'] or release['prerelease']:
        raise ValueError('A published stable release is required')
    tag = release['tag_name']
    if core:
        core_version(tag)
    elif not re.fullmatch(r'v\d+\.\d+\.\d+', tag):
        raise ValueError(f'Unexpected stable version: {tag}')
    return tag


def release_identity(app_tag, core_tag):
    core_base_tag, core_revision = core_version(core_tag)
    package_revision = FORK_REVISION + core_revision
    return {
        'release_tag': f'{app_tag}-anytls-{core_base_tag}-r{package_revision}',
        'fork_revision': FORK_REVISION, 'core_base_tag': core_base_tag,
        'core_revision': core_revision, 'package_revision': package_revision,
    }


def verify_release_identity(info, app_tag, core_tag, core_sha):
    identity = release_identity(app_tag, core_tag)
    expected = {'app_tag': app_tag, 'core_tag': core_tag, 'core_sha': core_sha,
                'release_tag': identity['release_tag'], 'fork_revision': FORK_REVISION}
    if any(info.get(key) != value for key, value in expected.items()):
        raise ValueError('Release tag already identifies a different app/core revision; preserve it and review the selected versions')
    for key in ('core_base_tag', 'core_revision', 'package_revision'):
        if key in info and info[key] != identity[key]:
            raise ValueError('Release revision metadata does not match the selected app/core')


def installers(version):
    return {
        f'clash-party-linux-{version}-amd64.deb',
        f'clash-party-linux-{version}-arm64.deb',
        f'clash-party-macos-{version}-arm64.pkg',
        f'clash-party-macos-{version}-x64.pkg',
        f'clash-party-win7-{version}-x64-setup.exe',
        f'clash-party-windows-{version}-x64-setup.exe',
    }


def recipe_sha256():
    digest = hashlib.sha256()
    for name in ('.anytls/client.patch', '.anytls/default-settings.patch', '.anytls/windows-update.patch',
                 '.anytls/overlay.py', '.anytls/check.py', '.anytls/release.py',
                 '.anytls/test_source_compat.mjs', '.anytls/test_windows_update.mjs'):
        digest.update(name.encode() + b'\0' + (ROOT / name).read_bytes().replace(b'\r\n', b'\n'))
    return digest.hexdigest()


def verify_release_assets(release, version, *, draft=False):
    names = installers(version)
    expected = names | {name + '.sha256' for name in names} | METADATA
    assets = release['assets']
    if release['draft'] != draft or release.get('prerelease', False):
        raise ValueError('Release publication state changed; refusing to modify it')
    if (len(assets) != len(expected) or {asset['name'] for asset in assets} != expected
            or any(asset['size'] <= 0 or asset.get('state') != 'uploaded' for asset in assets)):
        raise ValueError('Release assets are incomplete or unexpected; refusing to treat it as complete')


def verify_source_info(info, app_tag, core_tag, core_sha):
    verify_release_identity(info, app_tag, core_tag, core_sha)
    if info.get('recipe_sha256') != recipe_sha256():
        raise ValueError('Unpublished source tag uses an older recipe; back it up and recreate it before retrying')


def verify_builds(builds, info, core_assets):
    if len(builds) != len(BUILD_CORES) or {build['build'] for build in builds} != set(BUILD_CORES):
        raise ValueError('Expected one build record for each of the six requested installers')
    for build in builds:
        target = BUILD_CORES[build['build']]
        extension = 'zip' if target.startswith('windows') else 'gz'
        asset = f'mihomo-{target}-{info["core_tag"]}.{extension}'
        if (build['repository'] != CORE or build['tag'] != info['core_tag']
                or build['source_commit'] != info['source_commit'] or build['asset'] != asset
                or not re.fullmatch(r'[a-f0-9]{64}', build['sha256'])
                or core_assets.get(asset) != 'sha256:' + build['sha256']):
            raise ValueError(f'Unexpected source or core binding for {build["build"]}')


def write_checksums(directory):
    sums = []
    for path in sorted(directory.iterdir()):
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        sums.append(f'{digest}  {path.name}')
        if path.suffix in ('.deb', '.pkg', '.exe'):
            sidecar = path.name + '.sha256'
            content = (digest + '\n').encode()
            (directory / sidecar).write_bytes(content)
            sums.append(f'{hashlib.sha256(content).hexdigest()}  {sidecar}')
    (directory / 'checksums.sha256').write_text('\n'.join(sums) + '\n', encoding='utf-8', newline='\n')


def output(**values):
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as file:
        for key, value in values.items():
            file.write(f'{key}={value}\n')


def prepare():
    repository = os.environ['GITHUB_REPOSITORY']
    app_tag = stable_tag(api(f'repos/{UPSTREAM}/releases/latest'))
    core_tag = stable_tag(api(f'repos/{CORE}/releases/latest'), core=True)
    core_ref = api(f'repos/{CORE}/git/ref/tags/{core_tag}')['object']
    while core_ref['type'] == 'tag':
        core_ref = api(f'repos/{CORE}/git/tags/{core_ref["sha"]}')['object']
    assert core_ref['type'] == 'commit'
    core_sha = core_ref['sha']
    identity = release_identity(app_tag, core_tag)
    release_tag = identity['release_tag']
    release = api(f'repos/{repository}/releases/tags/{release_tag}')
    if release and not release['draft']:
        verify_release_assets(release, app_tag[1:])
        info = json.loads(run('gh', 'release', 'download', release_tag, '--repo', repository,
                              '--pattern', 'build-info.json', '--output', '-'))
        verify_release_identity(info, app_tag, core_tag, core_sha)
        output(build='false')
        return

    core_assets = {asset['name'] for asset in api(f'repos/{CORE}/releases/tags/{core_tag}')['assets']}
    for name in ('linux-amd64-compatible', 'linux-arm64', 'darwin-amd64-compatible',
                 'darwin-arm64', 'windows-amd64-compatible', 'windows-amd64-compatible-go120'):
        extension = 'zip' if name.startswith('windows') else 'gz'
        assert f'mihomo-{name}-{core_tag}.{extension}' in core_assets, name
    assert 'sha256sum.txt' in core_assets

    source = ROOT / 'build-source'
    if source.exists():
        raise RuntimeError('build-source must be a fresh directory')
    existing = run('git', 'ls-remote', '--tags', 'origin', f'refs/tags/{release_tag}')
    if existing:
        run('git', 'fetch', 'origin', f'refs/tags/{release_tag}')
        run('git', 'worktree', 'add', '--detach', str(source), 'FETCH_HEAD')
        info = json.loads((source / '.anytls-build.json').read_text())
        verify_source_info(info, app_tag, core_tag, core_sha)
        verify_download_sources(source)
    else:
        run('git', 'fetch', f'https://github.com/{UPSTREAM}.git', f'refs/tags/{app_tag}')
        upstream_commit = run('git', 'rev-parse', 'FETCH_HEAD^{commit}')
        run('git', 'worktree', 'add', '--detach', str(source), upstream_commit)
        apply_overlay(source)
        shutil.rmtree(source / '.github/workflows')
        shutil.copytree(ROOT / '.github/workflows', source / '.github/workflows')
        shutil.copytree(ROOT / '.anytls', source / '.anytls', ignore=shutil.ignore_patterns('__pycache__'))
        info = {
            'app_repository': UPSTREAM, 'app_tag': app_tag, 'upstream_commit': upstream_commit,
            'core_repository': CORE, 'core_tag': core_tag, 'core_sha': core_sha,
            **identity,
            'overlay_commit': run('git', 'rev-parse', 'HEAD'),
            'patch_sha256': hashlib.sha256((ROOT / '.anytls/client.patch').read_bytes()).hexdigest(),
            'recipe_sha256': recipe_sha256(),
            'macos_signing': 'ad-hoc app / unsigned pkg, not notarized',
        }
        (source / '.anytls-build.json').write_text(json.dumps(info, indent=2) + '\n')
        run('python3', '.anytls/check.py', cwd=source)
        run('git', 'add', '-A', cwd=source)
        run('git', '-c', 'user.name=github-actions[bot]', '-c',
            'user.email=41898282+github-actions[bot]@users.noreply.github.com',
            'commit', '-m', f'chore(release): build {app_tag} with AnyTLS REALITY {core_tag}', cwd=source)
        run('git', 'push', 'origin', f'HEAD:refs/tags/{release_tag}', cwd=source)
    output(build='true', tag=release_tag, app_tag=app_tag, core_tag=core_tag,
           source_commit=run('git', 'rev-parse', 'HEAD', cwd=source))


def publish():
    tag = os.environ['RELEASE_TAG']
    info = json.loads(run('git', 'show', f'{tag}:.anytls-build.json'))
    version = info['app_tag'][1:]
    directory = ROOT / 'release-assets'
    actual = {p.name for p in directory.iterdir() if p.suffix in ('.deb', '.pkg', '.exe')}
    assert actual == installers(version), (actual, installers(version))
    builds = sorted(directory.glob('core-build-info-*.json'))
    expected_files = installers(version) | {f'core-build-info-{name}.json' for name in BUILD_CORES}
    if {p.name for p in directory.iterdir()} != expected_files or any(p.stat().st_size <= 0 for p in directory.iterdir()):
        raise ValueError('Missing, empty, or unexpected build artifacts')
    info['source_commit'] = run('git', 'rev-list', '-n', '1', tag)
    info['builds'] = [json.loads(p.read_text()) for p in builds]
    core_release = api(f'repos/{CORE}/releases/tags/{info["core_tag"]}')
    if stable_tag(core_release, core=True) != info['core_tag']:
        raise ValueError('Core release changed during the build')
    verify_builds(info['builds'], info, {asset['name']: asset.get('digest') for asset in core_release['assets']})
    (directory / 'build-info.json').write_text(json.dumps(info, indent=2) + '\n')
    for path in builds:
        path.unlink()
    notes = (f"Upstream: [{info['app_tag']}](https://github.com/{UPSTREAM}/releases/tag/{info['app_tag']})\n\n"
             f"Core: [{info['core_tag']}](https://github.com/{CORE}/releases/tag/{info['core_tag']}); AnyTLS + REALITY enabled.\n\n"
             'Only the six requested installers are built. macOS PKGs are unsigned and not notarized; '
             'no Apple Developer identity is claimed. Windows installers are unsigned. '
             'Win7 uses Electron 22 and the Go 1.20-compatible core; no Windows 7 runtime test was performed.\n\n'
             'Updates come from this fork. An app-only version comparison does not prompt again when only the bundled core changes. '
             'See build-info.json and checksums.sha256 for source and asset provenance.\n')
    (directory / 'latest.yml').write_text(json.dumps({'version': version, 'changelog': notes}) + '\n')
    (ROOT / 'release-notes.md').write_text(notes)
    write_checksums(directory)
    repository = os.environ['GITHUB_REPOSITORY']
    release = release_for_tag(repository, tag)
    if release and not release['draft']:
        raise RuntimeError('Refusing to modify an already published release')
    if not release:
        run('gh', 'release', 'create', tag, '--draft', '--verify-tag', '--title',
            f'{info["app_tag"]} + AnyTLS REALITY {info["core_tag"]}', '--notes-file', 'release-notes.md')
    run('gh', 'release', 'upload', tag, *map(str, sorted(directory.iterdir())), '--clobber')
    verify_release_assets(release_for_tag(repository, tag), version, draft=True)
    run('gh', 'release', 'edit', tag, '--draft=false', '--latest', '--notes-file', 'release-notes.md')


def selftest():
    assert stable_tag({'tag_name': 'v2.0.3', 'draft': False, 'prerelease': False}) == 'v2.0.3'
    for bad in ('alpha', 'v2.0.3-beta', 'v2.0.3/../../x'):
        try:
            stable_tag({'tag_name': bad, 'draft': False, 'prerelease': False})
        except ValueError:
            pass
        else:
            raise AssertionError(bad)
    assert len(installers('2.0.3')) == 6
    print('Release input and artifact checks passed')


if __name__ == '__main__':
    {'prepare': prepare, 'publish': publish, 'selftest': selftest}[sys.argv[1]]()
