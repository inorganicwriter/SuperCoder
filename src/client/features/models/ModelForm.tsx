/**
 * 新增 / 编辑一个模型：先选供应商，再填密钥，然后从接口读模型名来挑。
 * 接口地址由供应商带出，放在"更多选项"里；自定义供应商才直接要求填写。
 */

import { useState } from "react";
import { OFFLINE_MODEL_ID, type ModelProfile, type ModelProfileView } from "../../../shared/domain/model.js";
import { t } from "../../locale/index.js";
import { useClientState, useStore } from "../../render/SessionProvider.js";
import { useUnsaved } from "../settings/guard.js";
import { RemoveRow, SubHead } from "../settings/parts.js";
import styles from "../settings/rows.module.css";
import { deriveId, parseTokenCount } from "../settings/text.js";

interface Preset {
  readonly id: string;
  readonly name: string;
  readonly kind: ModelProfile["kind"];
  readonly baseUrl: string;
  /** 本机服务不校验密钥，但请求里得有一个：留空时替用户填上。 */
  readonly placeholderKey?: string;
}

/** 只带出协议类型与接口地址，不预填具体模型名。 */
const PRESETS: readonly Preset[] = [
  { id: "deepseek", name: "DeepSeek", kind: "deepseek", baseUrl: "https://api.deepseek.com" },
  { id: "openai", name: "OpenAI", kind: "openai-compatible", baseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", name: "Anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1" },
  { id: "google", name: "Google Gemini", kind: "openai-compatible", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { id: "openrouter", name: "OpenRouter", kind: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "moonshot", name: "Moonshot", kind: "openai-compatible", baseUrl: "https://api.moonshot.cn/v1" },
  { id: "ollama", name: "Ollama", kind: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", placeholderKey: "ollama" },
];

interface Draft {
  readonly preset: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly key: string;
  readonly context: string;
}

export function ModelForm({ profile, onBack, onSaved }: {
  /** null = 新增。 */
  readonly profile: ModelProfileView | null;
  readonly onBack: () => void;
  readonly onSaved: (id: string) => void;
}): JSX.Element {
  const state = useClientState();
  const store = useStore();
  const [initial] = useState<Draft>(() =>
    profile === null
      ? { preset: "", label: "", baseUrl: "", model: "", key: "", context: "" }
      : { preset: "saved", label: profile.label, baseUrl: profile.baseUrl, model: profile.model, key: "", context: profile.contextWindow === undefined ? "" : String(profile.contextWindow) },
  );
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  /** 档案已写入但密钥没写成时记住 id，重试不会再建一份。 */
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [available, setAvailable] = useState<readonly string[]>([]);
  const [listError, setListError] = useState<string | null>(null);

  const preset = PRESETS.find((item) => item.id === draft.preset);
  // 只选了供应商、还没填任何内容，离开时不必追问。
  const blank = profile === null && draft.key === "" && draft.model === "" && draft.label === "" && draft.context === "" && draft.baseUrl === (preset?.baseUrl ?? "");
  useUnsaved(!blank && JSON.stringify(draft) !== JSON.stringify(initial));
  const chosen = draft.preset !== "";
  const custom = draft.preset === "custom";
  const validUrl = originOf(draft.baseUrl) !== null;
  // 已存的密钥只给原来的主机用；换了主机要重新填，免得把它发给另一家。
  const moved = profile !== null && originOf(draft.baseUrl) !== originOf(profile.baseUrl);
  const keySaved = profile?.hasKey === true && !moved;
  const key = draft.key.trim() !== "" ? draft.key.trim() : (preset?.placeholderKey ?? "");
  const contextWindow = parseTokenCount(draft.context);
  const canSave = chosen && draft.model.trim() !== "" && validUrl && contextWindow !== null && (key !== "" || keySaved);

  const set = (part: Partial<Draft>): void => setDraft((prev) => ({ ...prev, ...part }));

  const load = async (): Promise<void> => {
    setLoading(true);
    setListError(null);
    const result = await store.availableModels({
      baseUrl: draft.baseUrl.trim(),
      kind: preset?.kind ?? profile?.kind ?? "openai-compatible",
      ...(key === "" ? {} : { key }),
      ...(profile === null ? {} : { id: profile.id }),
    });
    setLoading(false);
    setAvailable(result.models);
    setListError(result.ok ? (result.models.length === 0 ? t("model.listEmpty") : null) : result.message);
  };

  const save = async (): Promise<void> => {
    if (!canSave || saving) return;
    const model = draft.model.trim();
    const names = new Set(state.models.filter((item) => item.id !== profile?.id).map((item) => item.label));
    const suggested = preset === undefined ? model : names.has(preset.name) ? `${preset.name} · ${model}` : preset.name;
    const label = draft.label.trim() === "" ? suggested : draft.label.trim();
    // "mock" 是旧离线档案的保留 id，读取时会被过滤，不能分给用户的档案。
    const id = profile?.id ?? createdId ?? deriveId(label, new Set([OFFLINE_MODEL_ID, ...state.models.map((item) => item.id)]), "model");
    setSaving(true);
    const base: ModelProfile = profile ?? {
      id,
      label,
      kind: preset?.kind ?? "openai-compatible",
      baseUrl: "",
      model,
      structuredOutput: "none",
      // 还没有默认模型时，新加的档案成为默认。
      default: !state.models.some((item) => item.default),
    };
    // 清空就是改回默认，不能把档案里的旧值带回去。
    const { contextWindow: _previous, ...rest } = base;
    const saved = await store.saveModel({ ...rest, label, baseUrl: draft.baseUrl.trim(), model, ...(contextWindow == null ? {} : { contextWindow }) });
    if (saved) setCreatedId(id);
    const done = saved && (key === "" || (await store.setSecret(base.secretKey ?? `model:${id}`, key)));
    setSaving(false);
    if (done) onSaved(id);
  };

  const query = draft.model.trim().toLowerCase();
  const picks = available.includes(draft.model.trim()) ? [] : available.filter((name) => name.toLowerCase().includes(query));
  const usedBy = profile === null ? [] : state.agents.filter((agent) => agent.selectedModel === `profile:${profile.id}`).map((agent) => agent.label);

  const urlField = (
    <label className={styles.field}>
      <span>{t("model.baseUrl")}</span>
      <input value={draft.baseUrl} placeholder="https://" spellCheck={false} onChange={(event) => { set({ baseUrl: event.target.value }); setAvailable([]); }} />
      {draft.baseUrl.trim() !== "" && !validUrl ? <span className={`${styles.hint} ${styles.bad}`}>{t("model.badUrl")}</span> : null}
    </label>
  );

  // 自定义和本机服务的窗口往往较小，直接列出来；其余收在"更多选项"里。
  const smallWindow = custom || preset?.placeholderKey !== undefined;
  const contextField = (
    <label className={styles.field}>
      <span>{t("model.context")}</span>
      <input value={draft.context} placeholder={t("model.contextPlaceholder")} spellCheck={false} onChange={(event) => set({ context: event.target.value })} />
      <span className={contextWindow === null ? `${styles.hint} ${styles.bad}` : styles.hint}>{t(contextWindow === null ? "model.contextInvalid" : "model.contextHint")}</span>
    </label>
  );

  return (
    <div className={styles.panel}>
      <SubHead title={profile === null ? t("model.add") : profile.label} onBack={onBack} />
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {profile === null ? (
          <div className={styles.field}>
            <span>{t("model.provider")}</span>
            <div className={styles.choices} role="radiogroup" aria-label={t("model.provider")}>
              {[...PRESETS.map((item) => ({ id: item.id, name: item.name, baseUrl: item.baseUrl })), { id: "custom", name: t("model.custom"), baseUrl: "" }].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={draft.preset === item.id}
                  className={draft.preset === item.id ? `${styles.choice} ${styles.choiceOn}` : styles.choice}
                  onClick={() => {
                    if (draft.preset === item.id) return;
                    // 换供应商时密钥一并清空：上一家的密钥不该发给下一家。
                    set({ preset: item.id, baseUrl: item.baseUrl, model: "", key: "", context: "" });
                    setAvailable([]);
                    setListError(null);
                  }}
                >
                  {item.name}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {chosen ? (
          <>
            {custom ? urlField : null}
            <label className={styles.field}>
              <span>{t("model.key")}</span>
              <input
                type="password"
                autoComplete="off"
                value={draft.key}
                placeholder={keySaved ? t("model.keyKeep") : ""}
                onChange={(event) => set({ key: event.target.value })}
              />
              {preset?.placeholderKey !== undefined ? <span className={styles.hint}>{t("model.keyLocal")}</span> : null}
              {moved && profile?.hasKey === true && key === "" ? <span className={styles.warn}>{t("model.keyMoved")}</span> : null}
            </label>
            <div className={styles.field}>
              <span>{t("model.name")}</span>
              <div className={styles.inline}>
                <input
                  value={draft.model}
                  aria-label={t("model.name")}
                  placeholder={t("model.namePlaceholder")}
                  spellCheck={false}
                  onChange={(event) => set({ model: event.target.value })}
                />
                <button type="button" className={styles.secondary} disabled={loading || !validUrl} onClick={() => void load()}>
                  {loading ? t("model.listLoading") : t("model.listLoad")}
                </button>
              </div>
              {listError !== null ? <span role="status" className={`${styles.hint} ${styles.bad}`}>{listError}</span> : null}
              {picks.length > 0 ? (
                <ul className={styles.picks} aria-label={t("model.listLoad")}>
                  {picks.map((name) => (
                    <li key={name}><button type="button" className={styles.pick} onClick={() => set({ model: name })}>{name}</button></li>
                  ))}
                </ul>
              ) : null}
            </div>
            {smallWindow ? contextField : null}
            <details className={styles.details}>
              <summary className={styles.detailsSummary}>{t("settings.more")}</summary>
              <div className={`${styles.form} ${styles.detailsBody}`}>
                {custom ? null : urlField}
                {smallWindow ? null : contextField}
                <label className={styles.field}>
                  <span>{t("model.label")}</span>
                  <input value={draft.label} placeholder={preset?.name ?? draft.model} onChange={(event) => set({ label: event.target.value })} />
                </label>
              </div>
            </details>
            <div className={styles.formActions}>
              <button type="submit" className={styles.primary} disabled={!canSave || saving}>{saving ? t("settings.saving") : t("model.saveAndTest")}</button>
            </div>
          </>
        ) : null}
      </form>
      {profile === null ? null : (
        <RemoveRow
          label={t("model.remove")}
          warning={usedBy.length === 0 ? t("model.removeWarning") : t("model.removeUsed").replace("{agents}", usedBy.join(", "))}
          onRemove={async () => { if (await store.removeModel(profile.id)) onBack(); }}
        />
      )}
    </div>
  );
}

function originOf(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}
