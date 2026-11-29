import { Button } from '@heroui/react'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { checkUpdate, downloadAndInstallUpdate } from '@renderer/utils/ipc'
import React, { lazy, Suspense, useEffect, useRef, useState } from 'react'
import useSWR from 'swr'
import { platform } from '@renderer/utils/init'
import { MdNewReleases } from 'react-icons/md'

const UpdaterModal = lazy(() => import('./updater-modal'))

interface Props {
  iconOnly?: boolean
}

const UpdaterButton: React.FC<Props> = (props) => {
  const { appConfig } = useAppConfig()
  const { iconOnly } = props
  const { autoCheckUpdate = false, silentUpdate = true, useWindowFrame = false } = appConfig || {}
  const [openModal, setOpenModal] = useState(false)
  const silentUpdateInProgress = useRef(false)
  const { data: latest, mutate } = useSWR(
    autoCheckUpdate ? 'checkUpdate' : undefined,
    autoCheckUpdate ? checkUpdate : (): undefined => {},
    {
      refreshInterval: 1000 * 60 * 10
    }
  )
  const canSilentlyUpdate = platform === 'win32' || platform === 'darwin'
  const shouldSilentlyUpdate =
    autoCheckUpdate && silentUpdate && canSilentlyUpdate && !latest?.manualRetryRequired

  useEffect(() => {
    if (!latest || !shouldSilentlyUpdate || silentUpdateInProgress.current) return

    silentUpdateInProgress.current = true
    void downloadAndInstallUpdate(latest.version, true).catch(() => {
      silentUpdateInProgress.current = false
      if (latest.manualRetryRequired !== undefined) {
        void mutate(
          (current) => (current ? { ...current, manualRetryRequired: true } : current),
          false
        )
      }
    })
  }, [latest, shouldSilentlyUpdate, mutate])

  if (!latest || shouldSilentlyUpdate) return null

  return (
    <>
      {openModal && (
        <Suspense fallback={null}>
          <UpdaterModal
            version={latest.version}
            changelog={latest.changelog}
            windowsInstaller={latest.manualRetryRequired !== undefined}
            onClose={() => {
              setOpenModal(false)
            }}
          />
        </Suspense>
      )}
      {iconOnly ? (
        <Button
          isIconOnly
          variant="flat"
          className="rounded-full app-nodrag"
          color="danger"
          size="md"
          onPress={() => {
            setOpenModal(true)
          }}
        >
          <MdNewReleases className="text-[35px]" />
        </Button>
      ) : (
        <Button
          className={`fixed left-21.25 app-nodrag ${!useWindowFrame && platform === 'darwin' ? 'ml-15' : ''}`}
          color="danger"
          size="sm"
          onPress={() => {
            setOpenModal(true)
          }}
        >
          v{latest.version}
        </Button>
      )}
    </>
  )
}

export default UpdaterButton
