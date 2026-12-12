import { useCallback, useEffect, useRef, useState } from 'react'

import * as bridge from '../../services/tauri'
import type { UpdateInfo, UpdateProgress as UpdateProgressEvent, UpdateStarted } from '../../types/agent'

/**
 * Telling somebody a newer AICountly Remote is published, and installing it
 * if they say so.
 *
 * Checked once, when the window opens (`check_for_update`, which reads the
 * same manifest the website's download page does). Then:
 *
 *   * **a prompt**, Install update or Skip. Skip is a real answer: the
 *     application carries on exactly as it was, and nothing is asked again
 *     until it is next opened;
 *   * **a banner** for as long as this version is out of date, prompt
 *     answered or not, with Update now and the download page — so installing
 *     later never means waiting for the next launch.
 *
 * A check that failed — no network, the host down, a manifest this build
 * cannot read — is indistinguishable here from "up to date": nothing is
 * shown, and nothing else in the window waits on it.
 *
 * **Installing happens here, not on a web page.** Update now downloads this
 * computer's installer inside the application, checks it against the published
 * manifest, starts setup and closes — for an unsigned beta build too (owner's
 * decision, 12 Dec 2026; `remote_core::update` says why). The download page is
 * only the fallback: for a computer with no installer of its own, when the
 * download fails, or for anyone who prefers it. A build that is not
 * code-signed is said to be so, beside the button, before anything is fetched.
 *
 * **Required updates.** When the publisher sets a minimum build (the manifest's
 * `minimumBuild`) and this build is older, the prompt says Update required and
 * has no Skip: the window is unusable until the update is installed. The check
 * is repeated every few hours, so a window left open learns of it too.
 *
 * The prompt is not shown over a running session. It would sit on top of a
 * request to control this computer, which is a decision that must never be
 * hidden; the banner says the same thing without being in the way, and
 * installing is refused until the session ends anyway.
 */
export function Updates({
  sessionActive,
  onPromptChange,
}: {
  sessionActive: boolean
  /**
   * Whether the prompt is on screen. The web portal is drawn over this
   * window's page, so it has to step aside while the prompt is showing.
   */
  onPromptChange?: (showing: boolean) => void
}) {
  const [update, setUpdate] = useState<UpdateInfo | null>(null)
  const [prompting, setPrompting] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [started, setStarted] = useState<UpdateStarted | null>(null)
  const [progress, setProgress] = useState<UpdateProgressEvent | null>(null)
  const [error, setError] = useState<string | null>(null)

  // How far the download has got, and the moment setup is about to start.
  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | undefined

    void bridge
      .onUpdateProgress((next) => {
        if (!cancelled) setProgress(next)
      })
      .then((unlisten) => {
        if (cancelled) unlisten()
        else stop = unlisten
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
      stop?.()
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    void bridge.checkForUpdate().then((found) => {
      if (cancelled || !found) return

      setUpdate(found)
      setPrompting(true)
    })

    // A window left open for days still learns of a newer build, and of one it is required to install.
    const timer = window.setInterval(() => {
      void bridge.checkForUpdate().then((found) => {
        if (cancelled || !found) return

        setUpdate((current) => {
          const changed = current?.latestBuild !== found.latestBuild || current?.latestVersion !== found.latestVersion
          if (found.required || changed) setPrompting(true)
          return found
        })
      })
    }, RECHECK_EVERY_MS)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  const required = update?.required === true

  const openDownloadPage = useCallback(() => {
    if (!update) return

    void bridge.openUrl(update.downloadPageUrl).catch(() => undefined)
  }, [update])

  const install = useCallback(async () => {
    if (!update) return

    setError(null)

    // A build for this platform but not this architecture: there is nothing
    // this application may fetch for itself, so the page is where it goes.
    if (!update.installer) {
      openDownloadPage()
      setPrompting(false)
      return
    }

    setProgress(null)
    setInstalling(true)

    try {
      setStarted(await bridge.installUpdate())
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : typeof caught === 'string'
            ? caught
            : 'The update could not be installed.',
      )
    } finally {
      setInstalling(false)
    }
  }, [update, openDownloadPage])

  const skip = useCallback(() => {
    if (required) return

    setPrompting(false)
    setError(null)
  }, [required])

  // A required update cannot be put away: the prompt comes back whenever no session is running.
  const showingPrompt = update !== null && (prompting || required) && !sessionActive

  useEffect(() => {
    onPromptChange?.(showingPrompt)
  }, [showingPrompt, onPromptChange])

  // The prompt is in front of the window, so the keyboard goes to it: Tab used
  // to walk through every control behind it first, and Esc did nothing.
  const dialog = useRef<HTMLElement>(null)

  useEffect(() => {
    if (showingPrompt) dialog.current?.focus()
  }, [showingPrompt])

  if (!update) return null

  if (showingPrompt) {
    return (
      <div className="update-dialog__backdrop">
        <section
          ref={dialog}
          className="card update-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="update-dialog-title"
          tabIndex={-1}
          onKeyDown={(event) => {
            // Esc is Skip — unless the installer is already on its way, or the update is required.
            if (event.key === 'Escape' && !installing && !started) skip()
          }}
        >
          <h2 className="card__title" id="update-dialog-title">
            {required ? 'Update required' : 'Update available'}
          </h2>
          <p className="card__subtitle">
            {required
              ? `This version of AICountly Remote (${versionLabel(update.currentVersion, update.currentBuild)}) is no longer supported. Install ${versionLabel(update.latestVersion, update.latestBuild)} to keep using it.`
              : `AICountly Remote ${versionLabel(update.latestVersion, update.latestBuild)} is available. You have ${versionLabel(update.currentVersion, update.currentBuild)}.`}
          </p>

          <UpdateProgress
            update={update}
            installing={installing}
            progress={progress}
            started={started}
            error={error}
            onDownloadPage={openDownloadPage}
          />

          {started ? null : (
            <div className="update-dialog__actions">
              <button type="button" className="btn btn--primary" onClick={() => void install()} disabled={installing}>
                {installing ? busyLabel(progress) : 'Install update'}
              </button>
              {required ? (
                <button type="button" className="btn btn--secondary" onClick={openDownloadPage} disabled={installing}>
                  Download page
                </button>
              ) : (
                <button type="button" className="btn btn--secondary" onClick={skip} disabled={installing}>
                  Skip
                </button>
              )}
            </div>
          )}
        </section>
      </div>
    )
  }

  return (
    <div className="notice notice--info update-banner" role="status">
      <div className="update-banner__text">
        <p className="notice__title">
          {required
            ? 'Update required: install it when this session ends'
            : 'A new version of AICountly Remote is available'}
        </p>
        <p>
          Version {versionLabel(update.latestVersion, update.latestBuild)} is ready to install. You have{' '}
          {versionLabel(update.currentVersion, update.currentBuild)}.
        </p>
        <UpdateProgress
          update={update}
          installing={installing}
          progress={progress}
          started={started}
          error={error}
          onDownloadPage={openDownloadPage}
        />
      </div>

      {started ? null : (
        <div className="update-banner__actions">
          <button type="button" className="btn btn--primary" onClick={() => void install()} disabled={installing}>
            {installing ? busyLabel(progress) : 'Update now'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={openDownloadPage} disabled={installing}>
            Download page
          </button>
        </div>
      )}
    </div>
  )
}

/** How often an open window checks again: a required update reaches it within this. */
const RECHECK_EVERY_MS = 6 * 60 * 60 * 1000

/**
 * `1.0.0 (build 202610301030)`. Several builds go out as one version, so the
 * version alone would read "1.0.0 is available. You have 1.0.0."
 */
export function versionLabel(version: string, build: string | null | undefined): string {
  return build ? `${version} (build ${build})` : version
}

/** The button while an install is under way: the download, then setup starting. */
function busyLabel(progress: UpdateProgressEvent | null): string {
  return progress?.phase === 'starting' ? 'Starting setup…' : 'Downloading…'
}

/** `42% (46.2 of 110.0 MB)`, or nothing before the first byte arrives. */
function downloaded(progress: UpdateProgressEvent | null): string | null {
  if (!progress || progress.total <= 0) return null

  const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1)
  const percent = Math.min(100, Math.floor((progress.received / progress.total) * 100))

  return `${percent}% (${megabytes(progress.received)} of ${megabytes(progress.total)} MB)`
}

/**
 * Said once, beside the button, before anything is downloaded: this build is
 * not code-signed. It is installed all the same — that was the owner's call —
 * but nobody should meet the operating system's question without having been
 * told why it is asked.
 */
function UnsignedNote({ update }: { update: UpdateInfo }) {
  if (!update.installer || update.installer.signed) return null

  return (
    <p className="update-progress update-unsigned">
      {update.installer.kind === 'disk-image'
        ? 'This beta build is not code-signed yet, so macOS may ask you to confirm before it opens. '
        : 'This beta build is not code-signed yet, so Windows will ask you to confirm before setup runs. '}
      It is downloaded from aicountly.com and checked against the published file first.
    </p>
  )
}

/** What is happening with an install the person asked for, if anything. */
function UpdateProgress({
  update,
  installing,
  progress,
  started,
  error,
  onDownloadPage,
}: {
  update: UpdateInfo
  installing: boolean
  progress: UpdateProgressEvent | null
  started: UpdateStarted | null
  error: string | null
  onDownloadPage: () => void
}) {
  if (started) {
    return (
      <p className="update-progress" role="status">
        {started.platform === 'macos'
          ? `The installer is open in Finder. Drag AICountly Remote into Applications and replace the old version. This window closes in ${started.closesInSeconds} seconds.`
          : `The installer is starting. AICountly Remote closes in ${started.closesInSeconds} seconds so it can be updated, and the installer can open it again when it finishes.`}
      </p>
    )
  }

  if (installing) {
    if (progress?.phase === 'starting') {
      return (
        <p className="update-progress" role="status">
          The download is complete and checked. Starting setup…
        </p>
      )
    }

    const sofar = downloaded(progress)

    return (
      <div className="update-progress" role="status">
        <p>
          Downloading AICountly Remote {versionLabel(update.latestVersion, update.latestBuild)}
          {sofar ? `: ${sofar}.` : '. This can take a minute.'}
        </p>
        {progress && progress.total > 0 ? (
          <progress
            className="update-progress__bar"
            aria-label="Download progress"
            value={Math.min(progress.received, progress.total)}
            max={progress.total}
          />
        ) : null}
      </div>
    )
  }

  if (error) {
    return (
      <>
        <div className="notice notice--danger update-progress" role="alert">
          <p>{error}</p>
          <p>
            Nothing was installed. You can try again, or download it yourself.{' '}
            <button type="button" className="link-button" onClick={onDownloadPage}>
              Open the download page
            </button>
          </p>
        </div>
        <UnsignedNote update={update} />
      </>
    )
  }

  if (!update.installer) {
    return (
      <p className="update-progress">
        Installing opens the download page, where you can get the right version for this computer.
      </p>
    )
  }

  return <UnsignedNote update={update} />
}
