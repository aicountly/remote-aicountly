import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'

/**
 * A small icon button whose details show on hover, on keyboard focus, and on a
 * click or tap (which keeps them open until Escape, a second click, or a click
 * elsewhere).
 *
 * The button is a real button, so it is in the tab order, and it carries the
 * accessible name; the details are tied to it with `aria-describedby` and are
 * announced when they change, so details that arrive after a request are read
 * out too. Nothing inside is interactive: it is something to read.
 *
 * It is placed with fixed coordinates taken from the button, because the
 * tables it sits in scroll inside their own box and would clip it.
 */

interface Props {
  /** The button's accessible name: what the details are about. */
  label: string
  icon: ReactNode
  tone?: 'neutral' | 'danger'
  /** Called each time the details open — where a lazy read starts. */
  onOpen?: () => void
  children: ReactNode
}

export default function InfoPopover({ label, icon, tone = 'neutral', onOpen, children }: Props) {
  const id = useId()
  const wrapper = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [place, setPlace] = useState<CSSProperties>({})

  const open = hovered || focused || pinned

  const show = useCallback(() => {
    const rect = button.current?.getBoundingClientRect()
    if (rect) {
      const right = Math.max(8, window.innerWidth - rect.right)
      // Below the button, unless there is no room left there.
      setPlace(
        rect.bottom + 240 > window.innerHeight && rect.top > 240
          ? { right, bottom: window.innerHeight - rect.top + 6 }
          : { right, top: rect.bottom + 6 },
      )
    }
  }, [])

  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) {
      show()
      onOpen?.()
    }
    wasOpen.current = open
  }, [open, show, onOpen])

  // Pinned open by a click: a click anywhere else lets go of it.
  useEffect(() => {
    if (!pinned) return

    function outside(event: MouseEvent) {
      if (!wrapper.current?.contains(event.target as Node)) setPinned(false)
    }

    document.addEventListener('mousedown', outside)

    return () => document.removeEventListener('mousedown', outside)
  }, [pinned])

  function close() {
    setHovered(false)
    setFocused(false)
    setPinned(false)
  }

  return (
    <span
      ref={wrapper}
      className="info-popover"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation()
          close()
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className={`info-popover__button info-popover__button--${tone}`}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => setPinned((current) => !current)}
      >
        {icon}
      </button>

      {open ? (
        <span id={id} role="tooltip" aria-live="polite" className="info-popover__panel" style={place}>
          {children}
        </span>
      ) : null}
    </span>
  )
}
