import { useStore } from "../store";
import { t } from "../lib/i18n";
import { PLAYBACK_RATES } from "../lib/playbackRates";

export function SpeechRate() {
  const rate = useStore((state) => state.settings.ttsRate || 1);
  return <select className="ra-rate" aria-label={t("语速")} value={rate}
    onChange={(event) => void useStore.getState().saveSettings({ ttsRate: Number(event.target.value) })}>
    {PLAYBACK_RATES.map((value) => <option key={value} value={value}>{value}×</option>)}
  </select>;
}
