import { useEffect, useRef, type ReactNode } from "react"
import { LoaderCircle } from "lucide-react"

export function Brand() {
  return <div className="brand">
    <img src="/admin/mark.svg" width="38" height="38" alt="" />
    Sanguine
  </div>
}

export function Heading({ children }: { children: string }) {
  const ref = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    document.title = children + " · Sanguine"
    ref.current?.focus()
  }, [children])
  return <h1 tabIndex={-1} ref={ref}>{children}</h1>
}

export function Action({ children, busy, loading, onClick }: {
  children: ReactNode
  busy: boolean
  loading: string
  onClick?: () => void
}) {
  return <button className="action" disabled={busy} type={onClick ? "button" : "submit"} onClick={onClick}>
    {busy ? <><LoaderCircle className="spin" />{loading}</> : children}
  </button>
}

// A folded ribbon drawn from fine contour lines, shared by the cover and rail.
const contours = Array.from({ length: 104 }, (_, index) => {
  const t = index / 103
  return <path key={index} d={`M-100 ${480 + 430*t}
    C ${110 + 270*t} ${410 - 630*t}, ${610 - 500*t} ${1060 - 480*t}, 700 ${315 + 300*t}`} />
})

export function Ribbon() {
  return <svg className="ribbon" viewBox="0 0 600 900" preserveAspectRatio="xMidYMid slice"
    aria-hidden="true" fill="none" strokeWidth="1.25">
    <defs>
      <linearGradient id="silk" x1="0" x2="0.9" y1="0" y2="0.3">
        <stop stopColor="#d32347" />
        <stop offset=".35" stopColor="#ff9378" />
        <stop offset=".63" stopColor="#ee3555" />
        <stop offset="1" stopColor="#ff876b" />
      </linearGradient>
    </defs>
    <g stroke="url(#silk)">
      <g transform="translate(600 1080) rotate(180)" opacity=".55">{contours}</g>
      {contours}
    </g>
  </svg>
}
