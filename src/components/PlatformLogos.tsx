import { AspectRatioId } from "../types/editor";

export type PlatformId =
  | "youtube"
  | "shorts"
  | "tiktok"
  | "reels"
  | "ig_post"
  | "ig_square"
  | "facebook"
  | "x"
  | "linkedin"
  | "pinterest"
  | "snapchat"
  | "twitch";

export interface PlatformPreset {
  id: PlatformId;
  label: string;
  aspect: AspectRatioId;
}

/** Canvas ratio each platform recommends for video. */
export const PLATFORM_PRESETS: PlatformPreset[] = [
  { id: "youtube", label: "YouTube", aspect: "16:9" },
  { id: "shorts", label: "YT Shorts", aspect: "9:16" },
  { id: "tiktok", label: "TikTok", aspect: "9:16" },
  { id: "reels", label: "IG Reels", aspect: "9:16" },
  { id: "ig_post", label: "IG Post", aspect: "4:5" },
  { id: "ig_square", label: "IG Square", aspect: "1:1" },
  { id: "facebook", label: "Facebook", aspect: "4:5" },
  { id: "x", label: "X / Twitter", aspect: "16:9" },
  { id: "linkedin", label: "LinkedIn", aspect: "1:1" },
  { id: "pinterest", label: "Pinterest", aspect: "2:3" },
  { id: "snapchat", label: "Snapchat", aspect: "9:16" },
  { id: "twitch", label: "Twitch", aspect: "16:9" },
];

/** Small, simplified platform marks (24×24). */
export function PlatformLogo({ id, size = 18 }: { id: PlatformId; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true } as const;
  switch (id) {
    case "youtube":
      return (
        <svg {...common}>
          <rect x="1.5" y="5" width="21" height="14" rx="4" fill="#FF0033" />
          <path d="M10 9l5 3-5 3z" fill="#fff" />
        </svg>
      );
    case "shorts":
      return (
        <svg {...common}>
          <rect x="6" y="1.5" width="12" height="21" rx="4.5" fill="#FF0033" />
          <path d="M10.2 9.2l4.3 2.8-4.3 2.8z" fill="#fff" />
        </svg>
      );
    case "tiktok": {
      const note = "M13 3.5v10.2a2.9 2.9 0 1 1-2.6-2.9 M13 3.5c.4 2.3 1.9 3.7 4.2 3.9";
      return (
        <svg {...common}>
          <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#010101" />
          <path d={note} transform="translate(-0.7 0.6)" fill="none" stroke="#25F4EE" strokeWidth="2.2" strokeLinecap="round" />
          <path d={note} transform="translate(0.7 -0.6)" fill="none" stroke="#FE2C55" strokeWidth="2.2" strokeLinecap="round" />
          <path d={note} fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    }
    case "reels":
    case "ig_post":
    case "ig_square":
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={`ig-${id}`} x1="0" y1="1" x2="1" y2="0">
              <stop offset="0" stopColor="#FEDA75" />
              <stop offset="0.35" stopColor="#FA7E1E" />
              <stop offset="0.6" stopColor="#D62976" />
              <stop offset="1" stopColor="#4F5BD5" />
            </linearGradient>
          </defs>
          <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill={`url(#ig-${id})`} />
          {id === "reels" ? (
            <>
              <rect x="5.5" y="5.5" width="13" height="13" rx="3.5" fill="none" stroke="#fff" strokeWidth="1.7" />
              <path d="M10.3 9.5l4 2.5-4 2.5z" fill="#fff" />
            </>
          ) : (
            <>
              <rect x="5.5" y="5.5" width="13" height="13" rx="4" fill="none" stroke="#fff" strokeWidth="1.7" />
              <circle cx="12" cy="12" r="3.1" fill="none" stroke="#fff" strokeWidth="1.7" />
              <circle cx="16.1" cy="7.9" r="0.95" fill="#fff" />
            </>
          )}
        </svg>
      );
    case "facebook":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="10.5" fill="#0866FF" />
          <path
            d="M13.2 22.4v-7.1h2.4l.4-2.8h-2.8v-1.8c0-.8.3-1.4 1.4-1.4H16V6.8c-.3 0-1.1-.1-2-.1-2 0-3.4 1.2-3.4 3.5v2.3H8.3v2.8h2.3v7.1"
            fill="#fff"
          />
        </svg>
      );
    case "x":
      return (
        <svg {...common}>
          <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#000" stroke="#3a3a3a" strokeWidth="0.8" />
          <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke="#fff" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );
    case "linkedin":
      return (
        <svg {...common}>
          <rect x="1.5" y="1.5" width="21" height="21" rx="4" fill="#0A66C2" />
          <rect x="6" y="10" width="2.6" height="8" fill="#fff" />
          <circle cx="7.3" cy="6.9" r="1.55" fill="#fff" />
          <path d="M10.9 10h2.5v1.2c.5-.8 1.4-1.4 2.7-1.4 2 0 2.9 1.3 2.9 3.6V18h-2.6v-4.2c0-1.1-.4-1.8-1.3-1.8-1 0-1.6.7-1.6 1.9V18h-2.6z" fill="#fff" />
        </svg>
      );
    case "pinterest":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="10.5" fill="#E60023" />
          <path
            d="M11.3 14.6c-.4 2.1-.9 4.1-2.3 5.1-.4-3 .6-5.2 1.1-7.6-.8-1.4.1-4.1 1.8-3.4 2.1.8-1.8 5.1.8 5.6 2.7.5 3.8-4.7 2.1-6.4-2.4-2.5-7.1-.1-6.5 3.5.1.9 1 1.1.4 2.3-1.6-.4-2.1-1.6-2-3.3.1-2.7 2.5-4.6 4.9-4.9 3-.3 5.8 1.1 6.2 3.9.4 3.2-1.4 6.7-4.6 6.4-.9-.1-1.3-.5-1.9-1.2z"
            fill="#fff"
          />
        </svg>
      );
    case "twitch":
      return (
        <svg {...common}>
          <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#9146FF" />
          <path d="M7 5.5h11v7.2l-3 3h-2.4l-2 2v-2H7.8z" fill="#fff" />
          <path d="M11.2 8.5v3.4M14.6 8.5v3.4" stroke="#9146FF" strokeWidth="1.5" />
        </svg>
      );
    case "snapchat":
      return (
        <svg {...common}>
          <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#FFFC00" />
          <path
            d="M12 5.3c2.4 0 3.9 1.8 3.9 4.1v1.6c.5.2 1-.2 1.4 0 .4.3.1.8-.4 1-.5.2-1.1.4-1 .9.3 1.2 1.4 2.3 2.6 2.6.3.1.3.4 0 .6-.5.3-1.2.3-1.5.6-.2.3-.1.8-.5.9-.5.1-1.2-.2-2 0-.9.3-1.4 1.2-2.5 1.2s-1.6-.9-2.5-1.2c-.8-.2-1.5.1-2 0-.4-.1-.3-.6-.5-.9-.3-.3-1-.3-1.5-.6-.3-.2-.3-.5 0-.6 1.2-.3 2.3-1.4 2.6-2.6.1-.5-.5-.7-1-.9-.5-.2-.8-.7-.4-1 .4-.2.9.2 1.4 0V9.4c0-2.3 1.5-4.1 3.9-4.1z"
            fill="#fff"
            stroke="#000"
            strokeWidth="0.9"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

/** Outline of the ratio itself, e.g. a tall box for 9:16. */
export function RatioShape({ aspect, size = 18 }: { aspect: string; size?: number }) {
  const [w, h] = aspect.split(":").map(Number);
  const scale = (size - 3) / Math.max(w, h);
  const bw = Math.max(4, w * scale);
  const bh = Math.max(4, h * scale);
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <rect
        x={(size - bw) / 2}
        y={(size - bh) / 2}
        width={bw}
        height={bh}
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  );
}
