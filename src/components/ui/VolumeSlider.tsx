import { ReactNode } from "react";
import { VOLUME_MAX } from "../../lib/audioEngine";
import { NumberSlider } from "./NumberSlider";

/** Bottom of the slider: treated as silence (−∞ dB). */
const DB_MIN = -60;
const DB_MAX = Math.round(20 * Math.log10(VOLUME_MAX)); // +20 dB

function toDb(gain: number) {
  if (gain <= 0.001) return DB_MIN;
  return Math.max(DB_MIN, Math.min(DB_MAX, 20 * Math.log10(gain)));
}

function toGain(db: number) {
  if (db <= DB_MIN + 0.05) return 0;
  return Math.min(VOLUME_MAX, Math.pow(10, db / 20));
}

/**
 * CapCut-style volume: the slider and the number are in dB (−∞ … +20 dB);
 * the clip still stores a linear gain (1 = 0 dB, 10 = +20 dB).
 */
export function VolumeSlider({
  value,
  onChange,
  endSlot,
}: {
  value: number;
  onChange: (gain: number) => void;
  endSlot?: ReactNode;
}) {
  return (
    <NumberSlider
      label="Volume"
      min={DB_MIN}
      max={DB_MAX}
      step={0.1}
      defaultValue={0}
      value={toDb(value)}
      format={(db) => (db <= DB_MIN + 0.05 ? "-∞" : `${db > 0.04 ? "+" : ""}${db.toFixed(1)}`)}
      parse={(raw) => {
        const cleaned = raw.replace(/[^\d.\-+eE]/g, "").trim();
        if (cleaned === "" || cleaned === "-") return DB_MIN;
        const n = Number(cleaned);
        return Number.isFinite(n) ? n : null;
      }}
      suffix="dB"
      endSlot={endSlot}
      onChange={(db) => onChange(toGain(db))}
    />
  );
}
