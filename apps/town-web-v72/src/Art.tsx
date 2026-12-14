import { colors } from './world'
export function Portrait({ i = 0, size = 42 }: { i?: number; size?: number }) {
  const c = colors[i % 10],
    hair = ['#394552', '#854533', '#394a4f', '#6f3f25', '#3c3939', '#925636'][i % 6]
  return (
    <svg className="portrait" width={size} height={size} viewBox="0 0 56 56">
      <circle cx="28" cy="28" r="28" fill={c} />
      <circle cx="28" cy="28" r="28" fill="#fff" opacity=".66" />
      <path d="M7 47Q10 37 28 37T49 47A28 28 0 0 1 7 47" fill={c} />
      <path fill="white" d="M16 38L28 52 40 38Z" />
      <path fill="#f4ab6e" d="M24 37h8v6h-8z" />
      <rect x="9" y="9" width="38" height={i % 2 ? 32 : 22} rx="13" fill={hair} />
      <rect x="7" y="25" width="42" height="9" fill="#ffb879" rx="5" />
      <rect x="12" y="12" width="32" height="29" rx="13" fill="#ffce92" />
      <path d="M10 25Q6 6 29 6Q48 5 46 24Q40 22 34 15Q29 23 14 20L12 28Z" fill={hair} />
      <path d="M20 26v3m15-3v3" stroke="#372e26" strokeWidth="3" strokeLinecap="round" />
      <path d="M25 34q3 3 6 0" fill="none" stroke="#9c5538" strokeWidth="1.7" strokeLinecap="round" />
      {i % 3 === 0 && (
        <g stroke={hair} strokeWidth="1.55" fill="none">
          <rect x="14" y="23" width="12" height="9" rx="4" />
          <rect x="30" y="23" width="12" height="9" rx="4" />
          <path d="M26 26h4" />
        </g>
      )}
      {!i && (
        <>
          <path fill="#20615b" d="M9 17q1-16 20-15 17 1 18 15z" />
          <path d="M8 16Q27 10 48 16L43 20Q30 17 12 20Z" fill="#143b3d" />
          <path fill="#ffce66" d="M28 5l5 3-2 5h-6l-2-5z" />
        </>
      )}
    </svg>
  )
}
