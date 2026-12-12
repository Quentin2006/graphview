import "./attachments.css";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { FormEvent } from "react";
import type {
  CustomEndpoint, EndpointApi, EndpointModel, HostReview, LoginState, LoginType, ModelOption, ModelRole, PodmanStatus, PrBackend, ProviderStatus, SettingsView,
} from "./settingsApi.ts";
import {
  answerLogin, cancelLogin, createAutomation, createEndpoint, deleteAutomation, deleteEndpoint, deleteProviderCredential, deleteSecret, getDoctor, getLogin, getPodmanStatus, getProviders, getSettings, getWebhookStatus,
  endpointProbeInput, listAutomationTemplates, listAutomations, listSecrets, probeEndpoint, putProviderKey, putRunSettings, putSecret, putSettings, putWebhookUrl, refreshModels, runAutomationNow, setAutomationEnabled, settingsErrText, startLogin, testEndpoint, updateAutomation, updateEndpoint, useModels,
} from "./settingsApi.ts";
import type { AutomationRecord, AutomationSchedule } from "../shared/automations.ts";
import type { DoctorReport } from "../shared/doctor.ts";
import { checkAutomation } from "../shared/automations.ts";
import { HOST_REVIEWS, MODEL_ROLES, PR_BACKENDS, RUN_NUMBER_SPECS, runSettingProblem, type RunSettings } from "../shared/settings.ts";
import { RUNTIME_IDS, RUNTIME_LABELS, type RuntimeId } from "../shared/runtime.ts";
import { RUN_ADVANCED_GROUPS, RUN_GROUPS, humanizeBytes, humanizeResumeDelays, mergeSavedRunSetting, parseRunInput, runFieldInfo } from "./runSettings.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { useEscapeClose } from "./modalEscape.ts";
import { refreshLines } from "./modelRefreshText.ts";
import { api, projectApi, type GraphSummary, type ProjectSummary } from "./api.ts";
import type { LibrarySummary } from "../shared/library.ts";
import { THEME_PREFS, useTheme, type ThemePref } from "./theme.ts";
import type { Skill, SkillInput, SkillScope } from "../shared/skills.ts";
import { SKILL_NAME_RE } from "../shared/skills.ts";
import { globalSkills, projectSkills, skillsErrText, type ProjectSkillsApi } from "./skillsApi.ts";
import { projectKnowledge, knowledgeErrText, type KnowledgeEntry, type KnowledgeInput } from "./knowledgeApi.ts";
import "./settings.css";

type Tab = "models" | "run" | "containers" | "doctor" | "secrets" | "skills" | "knowledge" | "automations" | "appearance";
/** Legacy "accounts"/"endpoints" deep links stay accepted (untouched callers still pass them)
 *  and normalize to the Models tab below; they are not rail tabs any more. */
export type SettingsTab = Tab | "accounts" | "endpoints";

/** IME composition flag for single-line inputs across the dialog: Enter while composing
 *  confirms the candidate and must never submit a form / save a field. Tracked at the
 *  dialog root (composition events bubble) and checked by each form's submit handler. */
let imeComposing = false;
const imeStart = () => { imeComposing = true; };
const imeEnd = () => { imeComposing = false; };
const imeActive = (e?: { nativeEvent?: { isComposing?: boolean } }) => imeComposing || !!e?.nativeEvent?.isComposing;

/** Humanize a server validation message at display time (server strings unchanged):
 *  known field errors get plain sentences; other "<key> must …" leaks drop the key. */
export function humanizeSettingsError(msg: string): string {
  const one = (s: string): string => {
    if (/^webhookUrl must be/.test(s) || /^webhookUrl must not be empty/.test(s))
      return "That isn't a valid URL. Use an http:// or https:// address — e.g. https://ntf.sh/my-topic.";
    if (/^name must be a non-empty string/.test(s)) return "Give this automation a name.";
    if (/^target\.name/.test(s)) return "Choose a graph (or template) for this automation to run.";
    if (/^schedule\.everyMinutes/.test(s)) return "Interval must be between 15 and 43,200 minutes.";
    const leak = s.match(/^[a-z][a-zA-Z0-9_.]*\s+(?=[a-z])/);
    if (leak) {
      const rest = s.slice(leak[0].length);
      if (/[A-Z.]/.test(leak[0]) || rest.startsWith("must "))
        return rest.charAt(0).toUpperCase() + rest.slice(1);
    }
    return s;
  };
  return msg.split("; ").map(one).join("; ");
}

/** One-line scope caption under each tab heading (where the settings apply). */
function ScopeCaption({ text }: { text: string }) {
  return <div className="set-scope">{text}</div>;
}

export function SettingsDialog({ onClose, projectId, initialTab = "models", invoker = null, focusAccount = null, scrollToId = null, onViewPrefChange }: {
  onClose: () => void; projectId?: string | null;
  /** Tab shown on open (the dialog mounts fresh per open). Legacy "accounts"/"endpoints"
   *  open the Models tab scrolled to the Connect / Local & custom servers section. */
  initialTab?: SettingsTab;
  /** Element to return focus to on close (the button that opened Settings), when known. */
  invoker?: HTMLElement | null;
  /** Provider card to scroll to on Accounts (first-run connect sheet); `key` pre-opens its API-key form. */
  focusAccount?: { id: string; key?: boolean } | null;
  /** Canvas view-pref writes from Appearance (minimap / edge labels): App owns the live state. */
  onViewPrefChange?: (kind: "minimap" | "edgelabels", value: "auto" | "on" | "off") => void;
  /** Element id to scroll into view after open (palette deep links beyond legacy accounts/endpoints). */
  scrollToId?: string | null;
}) {
  const [tab, setTab] = useState<Tab>(initialTab === "accounts" || initialTab === "endpoints" ? "models" : initialTab);
  // Legacy deep link: land on the matching Models-tab section (Connect / endpoints).
  useEffect(() => {
    const id = scrollToId ?? (initialTab === "accounts" ? "settings-models-connect" : initialTab === "endpoints" ? "settings-models-endpoints" : null);
    if (!id) return;
    const scroll = () => { try { document.getElementById(id)?.scrollIntoView({ block: "start" }); } catch { /* jsdom/headless: no scroll */ } };
    scroll();
    const t = setTimeout(scroll, 350); // after tab content renders
    return () => clearTimeout(t);
  }, [initialTab, scrollToId]);
  const [tabQuery, setTabQuery] = useState("");
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const { models, refresh: reloadModels } = useModels();
  const downOnBackdrop = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const reloadSettings = useCallback(async () => {
    try { setSettings(await getSettings()); setLoadError(""); }
    catch (e) { setLoadError(settingsErrText(e)); }
  }, []);
  useEffect(() => { void reloadSettings(); void reloadModels(); }, [reloadSettings, reloadModels]);
  // Project display name for the Automations scope caption ("This project" until/unless it resolves).
  useEffect(() => {
    if (!projectId) { setProjectName(null); return; }
    let dead = false;
    api.projects().then((list) => { if (!dead) setProjectName(list.find((p) => p.id === projectId)?.name ?? null); }).catch(() => {});
    return () => { dead = true; };
  }, [projectId]);
  // External changes (another tab/client) resync on return; RunField keeps a focused
  // field's draft, so this never clobbers what is being typed.
  useEffect(() => {
    const onFocus = () => { void reloadSettings(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reloadSettings]);

  /** A provider or endpoint changed: the model list and "ready" flag may differ now. */
  const changed = useCallback(() => {
    void reloadSettings();
    void reloadModels();
  }, [reloadSettings, reloadModels]);

  const invokerElement = useRef<HTMLElement | null>(null);
  useEscapeClose(onClose);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Focus trap (aria-modal, Palette pattern): Tab cycles through the dialog's
      // visible controls only, wrapping from the last back to the first.
      if (e.key !== "Tab") return;
      const els = [...(dialog.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [])]
        .filter((el) => el.getClientRects().length > 0);
      if (!els.length) return;
      e.preventDefault();
      const cur = els.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? (cur <= 0 ? els.length - 1 : cur - 1)
        : (cur < 0 || cur === els.length - 1 ? 0 : cur + 1);
      els[next]?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  // Initial focus goes to the first tab button (visible ring); on close, focus
  // returns to the invoker (prop when known, else whatever had focus at open).
  useEffect(() => {
    if (!invokerElement.current) {
      const ae = document.activeElement;
      invokerElement.current = invoker ?? (ae instanceof HTMLElement && ae !== document.body ? ae : null);
    }
    (dialog.current?.querySelector<HTMLButtonElement>(".set-tab.on") ?? dialog.current?.querySelector<HTMLButtonElement>(".set-tab"))?.focus();
    return () => {
      const target = invokerElement.current;
      const ae = document.activeElement as HTMLElement | null;
      if (target && document.contains(target)
        && (ae === document.body || ae === null || dialog.current?.contains(ae)))
        target.focus({ preventScroll: true });
    };
    // Mount-only: invoker/tab are captured at open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tabs: { id: Tab; label: string; keywords?: string }[] = [
    { id: "models", label: "Models", keywords: "accounts endpoints custom api base url credentials providers sign in api key webhook notifications model architect default title refresh picks" },
    { id: "run", label: "Run limits", keywords: "limits attempts host gate tokens budget token timeout parallel check resume" },
    { id: "containers", label: "Runtime & Git", keywords: "runtime git pr backend github podman containers pr pull request" },
    { id: "doctor", label: "Doctor", keywords: "doctor environment diagnostics node git podman port dirs project repo tailscale health check" },
    { id: "secrets", label: "Secrets", keywords: "secrets env environment variables project store" },
    { id: "skills", label: "Skills", keywords: "skills instructions global project markdown" },
    { id: "knowledge", label: "Knowledge", keywords: "knowledge constitution rules facts context agents.md claude.md import" },
    // Automations belong to one project: only offered when the dialog has a project context.
    ...(projectId ? [{ id: "automations" as Tab, label: "Automations", keywords: "automations schedule cron run graph template" }] : []),
    { id: "appearance", label: "Appearance", keywords: "appearance theme color dark light omarchy browser minimap edge labels" },
  ];
  const visibleTabs = tabQuery.trim()
    ? tabs.filter((t) => {
        const q = tabQuery.trim().toLowerCase();
        return t.label.toLowerCase().includes(q) || (t.keywords ?? "").includes(q);
      })
    : tabs;
  // The search filters the tablist, so the panel follows a tab that is still rendered:
  // otherwise aria-labelledby points at a removed tab and the panel shows a section the
  // list hides. No matches leaves no active tab (the panel is not a tabpanel then).
  const activeTab = visibleTabs.some((t) => t.id === tab) ? tab : visibleTabs[0]?.id;

  return (
    <div className="set-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} ref={dialog}
        onCompositionStart={imeStart} onCompositionEnd={imeEnd}>
        <nav className="set-tabs" role="tablist" aria-label="Settings sections">
          <div className="set-title" role="presentation">Settings</div>
          <input className="txt set-tab-search" type="search" aria-label="Search settings sections" placeholder="Search settings"
            value={tabQuery} onChange={(e) => setTabQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setTabQuery(""); } }} />
          {visibleTabs.map((t, i) => (
            <button key={t.id} ref={(el) => { tabRefs.current[i] = el; }} type="button" role="tab" id={`settings-tab-${t.id}`}
              className={`set-tab${activeTab === t.id ? " on" : ""}`} aria-selected={activeTab === t.id} aria-controls="settings-panel"
              tabIndex={activeTab === t.id ? 0 : -1}
              onClick={() => setTab(t.id)}
              onKeyDown={(e) => {
                let n: number | null = null;
                if (e.key === "ArrowDown" || e.key === "ArrowRight") n = (i + 1) % visibleTabs.length;
                else if (e.key === "ArrowUp" || e.key === "ArrowLeft") n = (i - 1 + visibleTabs.length) % visibleTabs.length;
                else if (e.key === "Home") n = 0;
                else if (e.key === "End") n = visibleTabs.length - 1;
                else return;
                e.preventDefault();
                setTab(visibleTabs[n]!.id);
                tabRefs.current[n]?.focus();
              }}>{t.label}</button>
          ))}
          {visibleTabs.length === 0 && <div className="set-note">No matching sections</div>}
        </nav>
        <div className="set-body" id="settings-panel" role={activeTab ? "tabpanel" : undefined}
          aria-labelledby={activeTab ? `settings-tab-${activeTab}` : undefined}
          aria-label={activeTab ? undefined : "Settings"}
          style={activeTab === "containers" ? { textAlign: "left" } : undefined}>
          <button type="button" className="iconbtn set-x" aria-label="Close settings" title="Close" onClick={onClose}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
          </button>
          {loadError && <div className="errors">{loadError}</div>}
          {/* Tabs with in-progress forms stay mounted (hidden) off-tab so typed work survives tab switches. */}
          <div hidden={activeTab !== "models"}><ModelsTab settings={settings} models={models} onSettings={setSettings} onChanged={changed} focusAccount={focusAccount} endpoints={settings?.customEndpoints ?? []} endpointsLoaded={settings !== null} onReloadModels={reloadModels} /></div>
          <div hidden={activeTab !== "models"}><WebhookCard /></div>
          {settings?.run ? <div hidden={activeTab !== "run"}>
            <RunTab run={settings.run} hostReview={settings.hostReview ?? "ask"} onSettings={setSettings} onSaved={(key, next) => setSettings((prev) => prev?.run
              ? { ...prev, run: mergeSavedRunSetting(prev.run, key, next) } : prev)} />
          </div> : activeTab === "run" && <div className="set-note">{settings ? "Run settings are unavailable." : "Loading settings…"}</div>}
          {activeTab === "containers" && <ContainersTab settings={settings} onSettings={setSettings} />}
          {activeTab === "doctor" && <DoctorTab projectId={projectId} />}
          <div hidden={activeTab !== "secrets"}><SecretsTab projectId={projectId ?? null} /></div>
          <div hidden={activeTab !== "skills"}><SkillsTab currentProject={projectId ?? null} /></div>
          <div hidden={activeTab !== "knowledge"}><KnowledgeTab currentProject={projectId ?? null} /></div>
          {projectId && <div hidden={activeTab !== "automations"}><AutomationsTab projectId={projectId} projectName={projectName} /></div>}
          {activeTab === "appearance" && <AppearanceTab onViewPrefChange={onViewPrefChange} />}
        </div>
      </div>
    </div>
  );
}

/* ===================== Appearance ===================== */

const THEME_LABEL: Record<ThemePref, string> = { system: "System", light: "Light", dark: "Dark", omarchy: "Omarchy" };

function titleCase(name: string): string {
  return name.replace(/[-_.]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function AppearanceTab({ onViewPrefChange }: {
  onViewPrefChange?: (kind: "minimap" | "edgelabels", value: "auto" | "on" | "off") => void;
}) {
  const { pref, resolved, omarchy, setPref } = useTheme();
  // Canvas view prefs: this-browser localStorage only (like the theme pref), mirrored into App live.
  const [minimap, setMinimap] = useState<"auto" | "on" | "off">(() => {
    try { const v = localStorage.getItem("graphview:minimap"); return v === "on" || v === "off" ? v : "auto"; }
    catch { return "auto"; }
  });
  const [edgeLabels, setEdgeLabels] = useState<"on" | "off">(() => {
    try { return localStorage.getItem("graphview:edgelabels") === "off" ? "off" : "on"; }
    catch { return "on"; }
  });
  const pickMinimap = (v: "auto" | "on" | "off") => {
    setMinimap(v);
    try { localStorage.setItem("graphview:minimap", v); } catch { /* storage unavailable */ }
    onViewPrefChange?.("minimap", v);
  };
  const pickEdgeLabels = (v: "on" | "off") => {
    setEdgeLabels(v);
    try { localStorage.setItem("graphview:edgelabels", v); } catch { /* storage unavailable */ }
    onViewPrefChange?.("edgelabels", v);
  };
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // Radiogroup pattern: arrows move focus to the next radio AND activate it (roving tabindex).
  const move = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    const i = THEME_PREFS.indexOf(pref);
    let next = i;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % THEME_PREFS.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + THEME_PREFS.length) % THEME_PREFS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = THEME_PREFS.length - 1;
    else return;
    e.preventDefault();
    setPref(THEME_PREFS[next]);
    btnRefs.current[next]?.focus({ preventScroll: true });
  };
  return (
    <section className="set-sec">
      <h3>Appearance</h3>
      <ScopeCaption text="This browser only — doesn't sync" />
      <div className="set-row">
        <div className="set-row-label">
          <div className="set-row-name">Color scheme</div>
          <div className="set-help">System follows your operating system's light or dark setting. Omarchy follows your active Omarchy desktop theme.</div>
          {pref === "system" && <div className="set-help">Currently: {resolved === "dark" ? "Dark" : "Light"}</div>}
          {pref === "omarchy" && <div className="set-help" aria-live="polite">{
            omarchy.status === "ok" && omarchy.name
              ? `Following: ${titleCase(omarchy.name)} (${resolved === "dark" ? "Dark" : "Light"})`
              : omarchy.status === "unavailable"
                ? `Omarchy theme not found: ${omarchy.reason ?? "unknown reason"}. Using System for now (fallback).`
                : "Looking for your Omarchy theme…"
          }</div>}
        </div>
        <div className="set-row-ctl">
          <div className="set-segment" role="radiogroup" aria-label="Color scheme">
            {THEME_PREFS.map((p, i) => (
              <button key={p} type="button" role="radio" aria-checked={pref === p}
                ref={(el) => { btnRefs.current[i] = el; }}
                tabIndex={pref === p ? 0 : -1} className={pref === p ? "on" : undefined}
                onClick={() => setPref(p)} onKeyDown={move}>{THEME_LABEL[p]}</button>
            ))}
          </div>
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-label">
          <div className="set-row-name">Minimap</div>
          <div className="set-help">Auto shows the minimap only on graphs with more than 6 nodes.</div>
        </div>
        <div className="set-row-ctl">
          <div className="set-segment" role="group" aria-label="Minimap">
            {(["auto", "on", "off"] as const).map((v) => (
              <button key={v} type="button" aria-pressed={minimap === v} className={minimap === v ? "on" : undefined}
                onClick={() => pickMinimap(v)}>{v === "auto" ? "Auto" : v === "on" ? "On" : "Off"}</button>
            ))}
          </div>
        </div>
      </div>
      <div className="set-row">
        <div className="set-row-label">
          <div className="set-row-name">Edge labels</div>
          <div className="set-help">Labels on graph edges: routes, loops and files.</div>
        </div>
        <div className="set-row-ctl">
          <div className="set-segment" role="group" aria-label="Edge labels">
            {(["on", "off"] as const).map((v) => (
              <button key={v} type="button" aria-pressed={edgeLabels === v} className={edgeLabels === v ? "on" : undefined}
                onClick={() => pickEdgeLabels(v)}>{v === "on" ? "On" : "Off"}</button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ===================== Accounts ===================== */

interface AccountDef {
  id: string;
  title: string;
  blurb: string;
  oauth: boolean;
  key: boolean;
  /** Provider ids for each action; both default to `id`. OpenAI uses one id per credential. */
  oauthProvider?: string;
  keyProvider?: string;
}
const ACCOUNTS: AccountDef[] = [
  { id: "anthropic", title: "Anthropic", blurb: "Claude — subscription or API key.", oauth: true, key: true },
  { id: "openai", title: "OpenAI", blurb: "GPT models — subscription or API key.", oauth: true, key: true, oauthProvider: "openai-codex" },
  { id: "opencode-go", title: "OpenCode Go", blurb: "OpenCode Go subscription API key.", oauth: false, key: true },
  { id: "opencode", title: "OpenCode Zen", blurb: "Pay-as-you-go — API key.", oauth: false, key: true },
  { id: "github-copilot", title: "GitHub Copilot", blurb: "Copilot subscription sign-in.", oauth: true, key: false },
];

function AccountsTab({ onChanged, focusAccount = null }: { onChanged: () => void; focusAccount?: { id: string; key?: boolean } | null }) {
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    try { setProviders(await getProviders()); setError(""); }
    catch (e) { setError(settingsErrText(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const done = useCallback(() => { void reload(); onChanged(); }, [reload, onChanged]);

  return (
    <section className="set-sec">
      <p className="set-help">Connect at least one provider. Credentials stay on this machine. Hidden after saving.</p>
      {error && <div className="errors">{error}</div>}
      {!providers && !error && <div className="set-note">Loading…</div>}
      {providers && ACCOUNTS.map((def, i) => (
        <AccountCard key={def.id} def={def} providers={providers} onChanged={done} primary={i === 0}
          highlighted={focusAccount?.id === def.id} autoKey={focusAccount?.id === def.id && !!focusAccount?.key} />
      ))}
    </section>
  );
}

/** Server-side notify webhook (ntfy.sh-style POST): survives this tab closing. URL is write-only here. */
function WebhookCard() {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clearArm, setClearArm] = useState(false);
  useEffect(() => {
    if (!clearArm) return;
    const t = setTimeout(() => setClearArm(false), 3000);
    return () => clearTimeout(t);
  }, [clearArm]);
  useEffect(() => {
    let dead = false;
    getWebhookStatus().then((r) => { if (!dead) setConfigured(r.webhookConfigured); })
      .catch((e) => { if (!dead) setError(settingsErrText(e)); });
    return () => { dead = true; };
  }, []);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (imeComposing || !url.trim() || busy) return;
    setBusy(true); setError("");
    try { const r = await putWebhookUrl(url.trim()); setConfigured(r.webhookConfigured); setUrl(""); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try { const r = await putWebhookUrl(null); setConfigured(r.webhookConfigured); setUrl(""); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(false); }
  };
  return (
    <div id="settings-webhook" className={`set-card${configured ? " ok" : ""}`} style={{ scrollMarginTop: 12 }}>
      <div className="set-card-head">
        <div className="set-card-title">Notifications webhook</div>
        {configured !== null && <span className={`pill${configured ? " ok" : ""}`}>{configured ? "Webhook configured" : "Not configured"}</span>}
      </div>
      <div className="set-help">
        POST JSON here when a node needs attention, fails, or finishes — works even with no browser
        tab open (e.g. an <code>ntfy.sh</code> topic). Stored in the credential store; hidden after saving.
      </div>
      <form className="set-inline" onSubmit={(e) => void save(e)}>
        <input className="txt" type="password" autoComplete="off" spellCheck={false} value={url} placeholder="https://ntf.sh/…"
          aria-label="Notification webhook URL" onChange={(e) => setUrl(e.target.value)} />
        <button type="submit" className="sm primary" disabled={busy || !url.trim()}>Save</button>
        <button type="button" className="sm" disabled={busy || !configured}
          onClick={() => { if (!clearArm) { setClearArm(true); return; } setClearArm(false); void clear(); }}>
          {clearArm ? "Click again to remove" : "Clear"}</button>
      </form>
      {error && <div className="errors">{humanizeSettingsError(error)}</div>}
    </div>
  );
}

function AccountCard({ def, providers, onChanged, primary = false, highlighted = false, autoKey = false }: { def: AccountDef; providers: ProviderStatus[]; onChanged: () => void; /** First card: its .primary buttons stay filled; later cards render them as outline. */ primary?: boolean; /** Connect-sheet deep link: scroll this card into view on mount. */ highlighted?: boolean; /** Connect-sheet deep link: start with the API-key form open. */ autoKey?: boolean }) {
  const [login, setLogin] = useState(false);
  const [keyOpen, setKeyOpen] = useState(autoKey);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (highlighted) cardRef.current?.scrollIntoView({ block: "center" }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  /** Two-click arm for destructive credential removal ("oauth" | "key"), auto-disarming after 3 s. */
  const [arm, setArm] = useState<string | null>(null);
  useEffect(() => {
    if (!arm) return;
    const t = setTimeout(() => setArm(null), 3000);
    return () => clearTimeout(t);
  }, [arm]);

  const oauthId = def.oauthProvider ?? def.id;
  const keyId = def.keyProvider ?? def.id;
  const oauthStatus = providers.find((p) => p.id === oauthId);
  const keyStatus = providers.find((p) => p.id === keyId);
  // Truth from the status itself: one provider reports ONE credential (authType), so a
  // same-id card configured by API key must not claim a subscription (or vice versa).
  const oauthOn = def.oauth && !!oauthStatus?.configured && oauthStatus.authType !== "api_key";
  const keyOn = def.key && !!keyStatus?.configured && keyStatus.authType !== "oauth";
  const configured = oauthOn || keyOn;
  // Two credentials can only both exist when OAuth and key are distinct providers (OpenAI).
  const both = oauthOn && keyOn && oauthId !== keyId;
  const canOAuth = def.oauth && (oauthStatus?.supportsOAuth ?? true);
  const canKey = def.key && (keyStatus?.supportsApiKey ?? true);
  /** An OAuth credential can be removed when signed in; a key only when stored here (not from the environment). */
  const removable = (s: ProviderStatus | undefined) => !!s?.configured && (s.authType === "oauth" || s.source === "stored credential");
  const canSignOutOAuth = def.oauth && oauthOn && removable(oauthStatus) && (oauthStatus?.authType === "oauth" || oauthStatus?.authType === undefined);
  const canSignOutKey = def.key && keyOn && removable(keyStatus) && (keyStatus?.authType === "api_key" || keyStatus?.authType === undefined)
    && !(oauthId === keyId && canSignOutOAuth);

  const credentialLabel = (s: ProviderStatus | undefined) => s?.source ?? "API key";
  const oauthPart = oauthStatus?.subscription
    ? (oauthId !== keyId ? "ChatGPT subscription" : "subscription")
    : (oauthStatus?.source ?? "OAuth sign-in");
  const pillParts = both ? [oauthPart, "API key"]
    : oauthOn && (!keyOn || oauthId !== keyId) ? [oauthPart]
      : keyOn ? [credentialLabel(keyStatus)]
        : [];
  // Same-id status with no authType: oauthOn/keyOn both fire; show the single source once.
  const pillText = !configured ? "Not configured"
    : oauthId === keyId && oauthStatus?.authType === undefined ? `Configured · ${credentialLabel(oauthStatus)}`
      : `Configured · ${pillParts.join(" + ")}`;

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    if (imeComposing || !key.trim() || busy) return;
    setBusy(true); setError(""); setWarning("");
    // On rejection the server 400s and nothing is stored: the catch keeps the form open with the typed key intact.
    try { const r = await putProviderKey(keyId, key.trim()); setKey(""); setKeyOpen(false); setWarning(r.warning ?? ""); onChanged(); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(false); }
  };
  const signOut = async (id: string) => {
    setBusy(true); setError("");
    try { await deleteProviderCredential(id); onChanged(); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(false); }
  };

  return (
    <div ref={cardRef} id={`acct-${def.id}`} className={`set-card acct${configured ? " ok" : ""}${primary ? " primary" : ""}`}>
      <div className="set-card-head">
        <div className="set-card-title">{def.title}</div>
        {(oauthStatus || keyStatus)
          ? <span className={`pill${configured ? " ok" : ""}`}>{pillText}</span>
          : <span className="pill">Unknown</span>}
      </div>
      <div className="set-help">{def.blurb}</div>
      {!login && (
        <div className="set-actions">
          {canOAuth && (
            <button type="button" className={`sm${!configured ? " primary" : ""}`} disabled={busy}
              aria-label={oauthOn ? `Sign in to ${def.title} again` : `Sign in to ${def.title}`}
              onClick={() => { setLogin(true); setKeyOpen(false); setError(""); setWarning(""); }}>
              {oauthOn ? "Sign in again" : "Sign in"}
            </button>
          )}
          {canKey && !keyOpen && (
            <button type="button" className={`sm${!configured && !canOAuth ? " primary" : ""}`} disabled={busy}
              aria-label={keyOn ? `Replace API key for ${def.title}` : `Set API key for ${def.title}`}
              onClick={() => { setKeyOpen(true); setError(""); setWarning(""); }}>
              {keyOn ? "Replace API key" : "Set API key"}
            </button>
          )}
          {canSignOutOAuth && (
            <button type="button" className="sm" disabled={busy}
              aria-label={arm === "oauth" ? `Click again to remove ${def.title} sign-in` : `Sign out of ${def.title}`}
              onClick={() => { if (arm !== "oauth") { setArm("oauth"); return; } setArm(null); void signOut(oauthId); }}>
              {arm === "oauth" ? "Click again to remove" : canSignOutKey && oauthId !== keyId ? "Sign out of ChatGPT" : "Sign out"}
            </button>
          )}
          {canSignOutKey && (
            <button type="button" className="sm" disabled={busy}
              aria-label={arm === "key" ? `Click again to remove API key for ${def.title}` : `Remove API key for ${def.title}`}
              onClick={() => { if (arm !== "key") { setArm("key"); return; } setArm(null); void signOut(keyId); }}>
              {arm === "key" ? "Click again to remove" : canSignOutOAuth ? "Remove API key" : "Sign out"}
            </button>
          )}
        </div>
      )}
      {keyOpen && !login && (
        <form className="set-inline" onSubmit={(e) => void saveKey(e)} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setKeyOpen(false); setKey(""); } }}>
          <input className="txt" type="password" autoFocus autoComplete="off" spellCheck={false} value={key} placeholder="Paste API key"
            aria-label={`${def.title} API key`} onChange={(e) => setKey(e.target.value)} />
          <button type="submit" className="sm primary" disabled={busy || !key.trim()}>Save</button>
          <button type="button" className="sm" onClick={() => { setKeyOpen(false); setKey(""); }}>Cancel</button>
        </form>
      )}
      {login && (
        <LoginFlow providerId={oauthId} type="oauth"
          onClose={(ok) => { setLogin(false); if (ok) onChanged(); }} />
      )}
      {error && <div className="errors">{error}</div>}
      {warning && <div className="set-help">{warning}</div>}
    </div>
  );
}

/** Short copy for raw provider login failures: known bad-code errors get one line,
 *  JSON/long dumps collapse to a generic line, anything else keeps its first line. */
function loginErrorText(msg: string): string {
  if (/invalid_grant|token_expired|expired_token|token[^.]*expired|invalid[^.]*code|code[^.]*expired/i.test(msg))
    return "That code didn't work. Try again.";
  const first = (msg.split("\n")[0] ?? "").trim();
  if (!first || first.includes("{") || first.length > 160) return "Sign-in didn't complete. Try again.";
  return first;
}

/** Nothing auto-opens a browser window; the link button does. Replace provider copy that claims otherwise. */
function loginCopy(instructions?: string): string {
  if (!instructions || /browser (window|tab)[^.]*open|should open|will open|opens automatically/i.test(instructions))
    return "Open the sign-in page, then complete login there.";
  return instructions;
}

/** Drives the login-session API: start, poll every second, show links and prompts, send answers. */
function LoginFlow({ providerId, type, onClose }: { providerId: string; type: LoginType; onClose: (ok: boolean) => void }) {
  const [sid, setSid] = useState<string | null>(null);
  const [state, setState] = useState<LoginState | null>(null);
  const [startError, setStartError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const sidRef = useRef<string | null>(null);
  const kick = useRef<(() => void) | null>(null);
  const finished = useRef(false);

  useEffect(() => {
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    let id: string | null = null;
    finished.current = false;
    setSid(null); setState(null); setStartError("");

    const poll = async () => {
      if (dead || !id || polling) return;
      polling = true;
      clearTimeout(timer);
      try {
        const s = await getLogin(id);
        if (dead) return;
        setState(s);
        if (s.status !== "running") { finished.current = true; return; }
      } catch (e) {
        if (dead) return;
        setStartError(settingsErrText(e));
        finished.current = true;
        return;
      } finally { polling = false; }
      timer = setTimeout(() => void poll(), 1000);
    };
    kick.current = () => void poll();

    startLogin(providerId, type).then((r) => {
      if (dead) { void cancelLogin(r.sessionId).catch(() => {}); return; }
      id = r.sessionId; sidRef.current = id; setSid(id);
      void poll();
    }).catch((e) => { if (!dead) { setStartError(settingsErrText(e)); finished.current = true; } });

    return () => {
      dead = true; clearTimeout(timer); kick.current = null;
      if (id && !finished.current) void cancelLogin(id).catch(() => {});
    };
  }, [providerId, type, attempt]);

  const cancel = () => { onClose(false); };
  const status = state?.status;
  const events = state?.events ?? [];
  const prompt = status === "running" ? state?.prompt ?? null : null;
  const hasUrl = events.some((e) => e.type === "auth_url");

  return (
    <div className="set-login" role="group" aria-label="Sign in">
      {!state && !startError && <div className="set-note">Starting sign-in…</div>}
      {events.map((ev, i) => {
        if (ev.type === "auth_url") {
          return (
            <div key={i} className="set-step">
              <a className="set-open" href={ev.url} target="_blank" rel="noreferrer noopener">Open sign-in page ↗</a>
              <div className="set-help">{loginCopy(ev.instructions)}</div>
            </div>
          );
        }
        if (ev.type === "device_code") {
          return (
            <div key={i} className="set-step">
              <div className="set-help">Enter this code on the sign-in page:</div>
              <code className="set-code">{ev.userCode}</code>
              <a className="set-open" href={ev.verificationUri} target="_blank" rel="noreferrer noopener">Open sign-in page ↗</a>
            </div>
          );
        }
        if (ev.type === "info") {
          return (
            <div key={i} className="set-step">
              <div className="set-help">{ev.message}</div>
              {ev.links?.map((l) => (
                <a key={l.url} className="set-open" href={l.url} target="_blank" rel="noreferrer noopener">{l.label ?? l.url} ↗</a>
              ))}
            </div>
          );
        }
        return <div key={i} className="set-progress">{ev.message}</div>;
      })}
      {prompt && sid && (
        <PromptForm key={prompt.id} sid={sid} prompt={prompt} hasUrl={hasUrl}
          onSent={() => kick.current?.()} />
      )}
      {status === "running" && !prompt && state && <div className="set-progress"><span className="set-spin" aria-hidden="true" /> Waiting…</div>}
      {status === "done" && <div className="set-ok">Signed in.</div>}
      {status === "error" && <div className="errors">{loginErrorText(state?.error ?? "Sign-in failed.")}</div>}
      {startError && <div className="errors">{loginErrorText(startError)}</div>}
      <div className="set-actions">
        {status === "done" && <button type="button" className="sm primary" onClick={() => onClose(true)}>Done</button>}
        {(status === "error" || startError) && (
          <button type="button" className="sm primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        )}
        {status !== "done" && <button type="button" className="sm" onClick={cancel}>{status === "error" || startError ? "Close" : "Cancel"}</button>}
      </div>
    </div>
  );
}

function PromptForm({ sid, prompt, hasUrl, onSent }: {
  sid: string; prompt: NonNullable<LoginState["prompt"]>; hasUrl: boolean; onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const send = async (answer: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try { await answerLogin(sid, { promptId: prompt.id, text: answer }); onSent(); }
    catch (e) { setError(settingsErrText(e)); }
    finally { setBusy(false); }
  };

  if (prompt.type === "select") {
    return (
      <div className="set-step">
        <div className="set-prompt">{prompt.message}</div>
        <div className="set-options">
          {prompt.options?.map((o) => (
            <button key={o.id} type="button" className="set-option" disabled={busy} onClick={() => void send(o.id)}>
              <span>{o.label}</span>
              {o.description && <span className="set-help">{o.description}</span>}
            </button>
          ))}
        </div>
        {error && <div className="errors">{loginErrorText(error)}</div>}
      </div>
    );
  }
  const secret = prompt.type === "secret";
  const manual = prompt.type === "manual_code";
  return (
    <form className="set-step" onSubmit={(e) => { e.preventDefault(); if (!imeComposing && (text.trim() || prompt.type === "text")) void send(text.trim()); }}>
      <div className="set-prompt">{prompt.message}</div>
      {manual && !hasUrl && <div className="set-help">Waiting for the sign-in page link…</div>}
      <div className="set-inline">
        <input className="txt" type={secret ? "password" : "text"} autoFocus autoComplete="off" spellCheck={false} value={text}
          placeholder={prompt.placeholder ?? (manual ? "Paste the code" : "")} aria-label={prompt.message}
          onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="sm primary" disabled={busy || (prompt.type !== "text" && !text.trim())}>Submit</button>
      </div>
      {error && <div className="errors">{loginErrorText(error)}</div>}
    </form>
  );
}

/* ===================== Models ===================== */

interface RoleDef { role: ModelRole; label: string; help: string; autoLabel: string }
const ROLES: RoleDef[] = [
  { role: "defaultNodeModel", label: "Default agent model", help: "Default for nodes without their own.", autoLabel: "Auto" },
  { role: "architectModel", label: "Architect model", help: "Default for new Architect chats.", autoLabel: "Auto" },
  { role: "titleModel", label: "Title model", help: "Names new graphs.", autoLabel: "Same as Default agent model" },
  { role: "subagentModel", label: "Subagent model", help: "Model for subagents a node spawns.", autoLabel: "Savant (auto)" },
  { role: "verifyModel", label: "Browser verify model", help: "Judges browser verification screenshots.", autoLabel: "Same as Default agent model" },
];

function relativeTime(timestamp: string): string {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return timestamp;
  const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** Apply a PUT /settings response without reverting model roles changed after it was sent:
 *  roles in `stale` (applied locally since this request started) keep `prev`'s value; the
 *  effective model is kept for every role whose fallback chain includes a stale role
 *  (architect↔default fall back to each other, title falls back to both — server
 *  `effective()` in engine/settings.ts). Everything else comes from the response. */
export function mergeSettingsForRole(prev: SettingsView | null, next: SettingsView, stale: ReadonlySet<ModelRole>): SettingsView {
  if (!prev || stale.size === 0) return next;
  const out: SettingsView = { ...next, effective: { ...next.effective } };
  const chainStale = stale.has("architectModel") || stale.has("defaultNodeModel");
  for (const r of MODEL_ROLES) {
    if (stale.has(r)) out[r] = prev[r];
    if (chainStale || stale.has(r)) out.effective[r] = prev.effective[r];
  }
  return out;
}

function ModelsTab({ settings, models, onSettings, onChanged, focusAccount = null, endpoints, endpointsLoaded, onReloadModels }: {
  settings: SettingsView | null; models: ModelOption[]; onSettings: Dispatch<SetStateAction<SettingsView | null>>; onChanged: () => void;
  focusAccount?: { id: string; key?: boolean } | null; endpoints: CustomEndpoint[]; endpointsLoaded: boolean; onReloadModels: () => Promise<void>;
}) {
  const [status, setStatus] = useState<Partial<Record<ModelRole, "saving" | "saved" | "failed">>>({});
  const [errors, setErrors] = useState<Partial<Record<ModelRole, string>>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [refreshResult, setRefreshResult] = useState<import("../shared/settings.ts").ModelsRefreshResult | null>(null);
  const [refreshError, setRefreshError] = useState("");
  const timers = useRef<Partial<Record<ModelRole, ReturnType<typeof setTimeout>>>>({});
  useEffect(() => () => { Object.values(timers.current).forEach((t) => t && clearTimeout(t)); }, []);
  // Overlapping saves resolve out of order: per-role sequence drops a response superseded
  // by a newer change to the SAME role; `appliedAt` marks roles applied since a request
  // started so its full view cannot revert them (see mergeSettingsForRole).
  const roleSeq = useRef<Partial<Record<ModelRole, number>>>({});
  const appliedTick = useRef(0);
  const appliedAt = useRef<Partial<Record<ModelRole, number>>>({});

  const change = async (role: ModelRole, ref: string | null) => {
    const seq = (roleSeq.current[role] = (roleSeq.current[role] ?? 0) + 1);
    const startedAt = appliedTick.current;
    clearTimeout(timers.current[role]);
    setStatus((s) => ({ ...s, [role]: "saving" }));
    setErrors((s) => ({ ...s, [role]: undefined }));
    try {
      const view = await putSettings({ [role]: ref });
      if (roleSeq.current[role] !== seq) return; // superseded by a newer change to this role
      const stale = new Set(MODEL_ROLES.filter((r) => (appliedAt.current[r] ?? 0) > startedAt));
      onSettings((prev) => mergeSettingsForRole(prev, view, stale));
      appliedAt.current[role] = ++appliedTick.current;
      setStatus((s) => ({ ...s, [role]: "saved" }));
      timers.current[role] = setTimeout(() => setStatus((s) => ({ ...s, [role]: undefined })), 2500);
    } catch (e) {
      if (roleSeq.current[role] !== seq) return;
      setStatus((s) => ({ ...s, [role]: "failed" }));
      setErrors((s) => ({ ...s, [role]: settingsErrText(e) }));
    }
  };

  const nameOf = (ref: string | null | undefined) => (ref ? models.find((m) => m.ref === ref)?.name ?? ref : null);
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true); setRefreshError(""); setRefreshResult(null);
    try {
      const result = await refreshModels();
      // All pickers share useModels' cache. Reload even if loading settings fails.
      setRefreshResult(result);
      const [, updatedSettings] = await Promise.all([onReloadModels(), getSettings()]);
      onSettings(updatedSettings);
    } catch (e) { setRefreshError(settingsErrText(e)); }
    finally { setRefreshing(false); }
  };

  const scrollToEndpoints = () => {
    try { document.getElementById("settings-models-endpoints")?.scrollIntoView(); } catch { /* jsdom/headless: no scroll */ }
  };
  const renderRole = (r: RoleDef) => {
    if (!settings) return null;
    const st = status[r.role];
    const eff = nameOf(settings.effective[r.role]);
    return (
      <div className="set-row" key={r.role}>
        <div className="set-row-label">
          <div className="set-row-name">{r.label}</div>
          <div className="set-help">{r.help}</div>
          {settings[r.role] === null && eff && <div className="set-help">Currently: {eff}</div>}
        </div>
        <div className="set-row-ctl">
          <ModelPicker value={settings[r.role]} models={models} allowAuto autoLabel={r.autoLabel} label={r.label}
            onChange={(ref) => void change(r.role, ref)} />
          <span className={`set-saved${st ? ` ${st}` : ""}`} role="status" aria-live="polite">
            {st === "saving" ? "Saving…" : st === "saved" ? "Saved" : st === "failed" ? "Failed" : ""}
          </span>
        </div>
        {errors[r.role] && <div className="errors set-row-err">{errors[r.role]}</div>}
      </div>
    );
  };

  return (
    <section className="set-sec">
      <h3>Models</h3>
      <ScopeCaption text="Server · all projects" />
      {settings && models.length === 0 && (
        <div className="set-warn">
          No model connected yet — connect one provider below. You only need one.{" "}
          <button type="button" className="set-link" onClick={scrollToEndpoints}>or use a custom endpoint ↓</button>
        </div>
      )}
      <div id="settings-models-connect" className="set-model-subsec">
        <h4>Connect a provider</h4>
        <AccountsTab onChanged={onChanged} focusAccount={focusAccount} />
      </div>
      <div className="set-model-subsec">
        <div className="set-actions">
          <h4>Model for each job</h4>
          {models.length > 0 && <button type="button" className="set-link" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "Refreshing…" : "Refresh models"}</button>}
        </div>
        {models.length > 0 && <div className="set-help">{settings?.modelsRefreshedAt ? `Last refreshed: ${relativeTime(settings.modelsRefreshedAt)}` : "Never refreshed"}</div>}
        {refreshResult && <div role="status" aria-live="polite">{refreshLines(refreshResult, (ref) => nameOf(ref) ?? ref).map((line, i) =>
          <div key={i} className={line.includes(": failed — ") ? "errors" : "set-help"}>{line}</div>)}</div>}
        {refreshError && <div className="errors" role="alert">{refreshError}</div>}
        <p className="set-help">Changes are saved immediately. Leave a role on automatic to let Graphview choose from what you have connected.</p>
        {!settings && <div className="set-note">Loading…</div>}
        {settings && models.length === 0 && (
          <p className="set-help">After you connect a provider, Graphview picks a model for each job automatically. Picking one yourself is optional.</p>
        )}
        {settings && models.length > 0 && ROLES.slice(0, 2).map(renderRole)}
        {settings && models.length > 0 && (
          <details className="set-run-advanced"><summary>Advanced</summary>{ROLES.slice(2).map(renderRole)}</details>
        )}
      </div>
      <div id="settings-models-endpoints" className="set-model-subsec">
        <h4>Local & custom servers</h4>
        <EndpointsSection endpoints={endpoints} loaded={endpointsLoaded} onChanged={onChanged} />
      </div>
    </section>
  );
}

/* ===================== Run ===================== */

type RunKey = keyof RunSettings;
type OnRunSaved = (key: RunKey, next: RunSettings) => void;

function RunTab({ run, hostReview, onSettings, onSaved }: {
  run: RunSettings; hostReview: HostReview; onSettings: (s: SettingsView) => void; onSaved: OnRunSaved;
}) {
  const [reviewSaving, setReviewSaving] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const saveHostReview = async (next: HostReview) => {
    setReviewSaving(true); setReviewError("");
    try { onSettings(await putSettings({ hostReview: next })); }
    catch (e) { setReviewError(settingsErrText(e)); }
    finally { setReviewSaving(false); }
  };
  // Live drafts of the token-budget pair, for the non-blocking cross-field warning below.
  const [tokenDrafts, setTokenDrafts] = useState<Partial<Record<"tokenWarnAt" | "tokenStopAt", string>>>({});
  const onDraft = (key: RunKey, draft: string | null) => {
    if (key !== "tokenWarnAt" && key !== "tokenStopAt") return;
    setTokenDrafts((prev) => {
      if (draft === null) {
        if (!(key in prev)) return prev;
        const next = { ...prev }; delete next[key]; return next;
      }
      return prev[key] === draft ? prev : { ...prev, [key]: draft };
    });
  };
  const effToken = (key: "tokenWarnAt" | "tokenStopAt"): number => {
    const d = tokenDrafts[key];
    if (d !== undefined) { const n = parseRunInput(key, d); return typeof n === "number" ? n : NaN; }
    return run[key];
  };
  const tokWarn = effToken("tokenWarnAt");
  const tokStop = effToken("tokenStopAt");
  const tokenCrossWarning = tokWarn > 0 && tokStop > 0 && tokWarn > tokStop
    ? "Warn is above Stop — the graph will stop before warning." : undefined;
  const hostReviewId = useId();
  const hostReviewHelpId = `${hostReviewId}-help`;
  // Advanced disclosure open state, persisted like the sidebar shelves (Sidebar.tsx).
  const [advancedOpen, setAdvancedOpen] = useState(() => {
    try { return localStorage.getItem("graphview:run-advanced-open") === "1"; } catch { return false; }
  });
  const renderGroup = ({ title, help, keys }: (typeof RUN_GROUPS)[number]) => <section key={title} className="set-run-group" style={{ scrollMarginTop: 12 }}
    id={title === "Budgets" ? "settings-token-budgets" : title === "Scheduling & approval" ? "settings-max-attempts" : undefined}>
    <h4>{title}</h4>
    <p className="set-help">{help}</p>
    {keys.map((key) => <RunField key={key} setting={key} value={run[key]} onSaved={onSaved} onDraft={onDraft}
      warning={(key === "tokenWarnAt" || key === "tokenStopAt") ? tokenCrossWarning : undefined} />)}
  </section>;
  return <section className="set-sec">
    <h3>Run limits</h3>
    <ScopeCaption text="Server · all graphs" />
    <p className="set-help">These settings apply to all graphs.</p>
    <div className="set-row" id="settings-host-gate" style={{ scrollMarginTop: 12 }}>
      <div className="set-row-label">
        <label className="set-row-name" htmlFor={hostReviewId}>Host gate review</label>
        <div className="set-help" id={hostReviewHelpId}>Risky host commands and check commands wait for you (Ask), or a reviewer model decides first (Auto-review). If the reviewer times out or errors, the decision still comes to you.</div>
      </div>
      <div className="set-row-ctl">
        <select id={hostReviewId} aria-describedby={hostReviewHelpId} value={hostReview}
          disabled={reviewSaving} onChange={(e) => void saveHostReview(e.target.value as HostReview)}>
          {HOST_REVIEWS.map((v) => <option key={v} value={v}>{v === "ask" ? "Ask me (default)" : "Auto-review"}</option>)}
        </select>
      </div>
      {reviewError && <div className="errors set-row-err" role="alert">{reviewError}</div>}
    </div>
    {RUN_GROUPS.map(renderGroup)}
    <details className="set-run-advanced" open={advancedOpen} onToggle={(e) => {
      const open = e.currentTarget.open;
      setAdvancedOpen(open);
      try { localStorage.setItem("graphview:run-advanced-open", open ? "1" : "0"); } catch { /* storage unavailable */ }
    }}>
      <summary>Advanced limits</summary>
      {RUN_ADVANCED_GROUPS.map(renderGroup)}
    </details>
  </section>;
}

/** Swap a leading "<key> " in a run-setting problem for the field's human label. */
function humanizeRunError(setting: RunKey, label: string, text: string): string {
  const prefix = `${setting} `;
  const at = text.indexOf(prefix);
  return at >= 0 ? `${text.slice(0, at)}${label} ${text.slice(at + prefix.length)}` : text;
}

function RunField({ setting, value, onSaved, onDraft, warning }: {
  setting: RunKey; value: RunSettings[RunKey]; onSaved: OnRunSaved;
  onDraft?: (key: RunKey, draft: string | null) => void; warning?: string;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  // Token budgets render empty at stored 0 so the "Off" placeholder shows (storage stays 0).
  const shown = Array.isArray(value) ? value.join(", ")
    : (setting === "tokenWarnAt" || setting === "tokenStopAt") && value === 0 && draft === null ? "" : String(value);
  const setDraftBoth = (v: string | null) => { setDraft(v); onDraft?.(setting, v); };
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"" | "saving" | "saved">("");
  const focusedRef = useRef(false);
  // External settings change (focus reload / another save): a field that is not being
  // edited shows the server value instead of a stale draft; the focused field keeps typing.
  useEffect(() => {
    if (draft !== null && !focusedRef.current) { setDraftBoth(null); setError(""); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const { label, help: specHelp } = runFieldInfo(setting);
  // Shorter budget helpers (runSettings.ts keeps the long shared text for other callers).
  const help = setting === "tokenWarnAt"
    ? "Warn when total token use reaches this limit. 0 = off. Range 0–1,000,000,000."
    : setting === "tokenStopAt"
      ? "Pause the run at this limit — takes effect between steps; a step already running finishes first. 0 = off."
      : specHelp;
  const save = async (next: RunSettings[RunKey]) => {
    if (status === "saving") return;
    const problem = runSettingProblem(setting, next);
    // Rejected save: the field reverts to the last persisted value (draft=null shows it); the alert stays.
    if (problem) { setError(humanizeRunError(setting, label, problem)); setDraftBoth(null); return; }
    setError("");
    if (JSON.stringify(next) === JSON.stringify(value)) { setDraftBoth(null); return; }
    setStatus("saving");
    try {
      // The PUT returns the full run settings; the parent resyncs the dialog from it.
      onSaved(setting, await putRunSettings({ [setting]: next }));
      setDraftBoth(null); setError(""); setStatus("saved");
    } catch (e) { setError(humanizeRunError(setting, label, settingsErrText(e))); setDraftBoth(null); setStatus(""); }
  };
  // Range-only help ("1–100.") adds nothing over the label: skip it (unless modified, below).
  const rangeOnly = /^\d[\d,]*–[\d,]+( [a-z]+)?\.$/.test(help.trim());
  const numSpec = (RUN_NUMBER_SPECS as Record<string, { default: number; unit?: string }>)[setting];
  const modified = !!numSpec && typeof value === "number" && value !== numSpec.default;
  const showHelp = !rangeOnly || modified;
  const describedBy = [showHelp ? `${id}-help` : "", error ? `${id}-error` : "", warning ? `${id}-warn` : ""].filter(Boolean).join(" ");
  // Display-only humanized hints, computed from the stored value (inputs keep the stored format).
  const hint = setting === "resumeDelaysMs" && Array.isArray(value) && value.length ? humanizeResumeDelays(value as number[])
    : setting === "uploadMaxBytes" && typeof value === "number" ? humanizeBytes(value)
    : setting === "checkTimeoutSec" && typeof value === "number" && value >= 60 && value % 60 === 0 ? `(${value / 60} min)`
    : undefined;
  return <div className="set-row">
    <div className="set-row-label">
      <label className="set-row-name" htmlFor={id}>{label}</label>
      {showHelp && <div className="set-help" id={`${id}-help`}>
        {rangeOnly ? "" : help}
        {modified && numSpec && <span> ● modified · Default: {numSpec.default.toLocaleString()}{numSpec.unit ? ` ${numSpec.unit}` : ""}</span>}
      </div>}
    </div>
    <div className="set-row-ctl set-run-ctl">
      {typeof value === "boolean" ? <input id={id} type="checkbox" checked={value} aria-describedby={describedBy} aria-invalid={!!error}
        disabled={status === "saving"} onChange={(e) => void save(e.currentTarget.checked)} />
        : <input id={id} className="txt" inputMode={setting in RUN_NUMBER_SPECS ? "numeric" : "text"}
          value={draft ?? shown} placeholder={(setting === "tokenWarnAt" || setting === "tokenStopAt") ? "Off" : undefined}
          spellCheck={false} aria-describedby={describedBy} aria-invalid={!!error}
          readOnly={status === "saving"}
          onChange={(e) => { setDraftBoth(e.currentTarget.value); setError(""); setStatus(""); }}
          onFocus={() => { focusedRef.current = true; }}
          onBlur={() => { focusedRef.current = false; if (draft !== null) void save(parseRunInput(setting, draft)); }}
          onKeyDown={(e) => { if (e.key === "Enter" && !imeActive(e)) e.currentTarget.blur(); }} />}
      <span className={`set-saved ${status}`} role="status">{status === "saving" ? "Saving…" : status === "saved" ? "Saved" : ""}</span>
    </div>
    {hint && <div className="set-help set-row-err">{hint}</div>}
    {error && <div id={`${id}-error`} className="errors set-row-err" role="alert">{error}</div>}
    {warning && <div id={`${id}-warn`} className="set-warn set-row-err">{warning}</div>}
  </div>;
}

/* ===================== Containers ===================== */

const PR_LABEL: Record<PrBackend, string> = {
  auto: "Auto (use GitHub when available)",
  github: "GitHub (gh CLI)",
  local: "Local (records in the run)",
};
const PLATFORM_LABEL: Record<"arch" | "debian" | "fedora" | "macos", string> = {
  arch: "Arch", debian: "Debian / Ubuntu", fedora: "Fedora", macos: "macOS",
};

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable: the command stays selectable */ }
  };
  return <button type="button" className="sm" disabled={!navigator.clipboard} onClick={() => void copy()} title={text}>{copied ? "Copied" : label}</button>;
}

function PodmanCard() {
  const [status, setStatus] = useState<PodmanStatus | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const check = async (refresh = false) => {
    if (checking) return;
    setChecking(true); setError("");
    try { setStatus(await getPodmanStatus(refresh)); }
    catch (e) { setError(settingsErrText(e)); }
    finally { setChecking(false); }
  };
  useEffect(() => { void check(); }, []);
  return (
    <div className={`set-card podman-card${status?.available ? " ok" : ""}`}>
      <div className="set-card-head">
        <div className="set-card-title" style={{ marginRight: 0 }}>Podman</div>
        <span className={`pill${status?.available ? " ok" : ""}`}>
          {status === null ? "Checking…" : status.available ? `Available · v${status.version ?? "?"}` : "Not available"}
        </span>
        <button type="button" className="sm" disabled={checking} onClick={() => void check(true)}>{checking ? "Checking…" : "Re-check"}</button>
      </div>
      <div className="set-help">
        Nodes run in rootless Podman containers by default. Without Podman, only host-isolation graphs can run.
      </div>
      {status && !status.available && (
        <div className="set-warn">
          {status.error ? <div>{status.error}</div> : null}
          {status.commands && Object.entries(status.commands).map(([platform, command]) => (
            <div className="podman-cmd" key={platform}>
              <span>{PLATFORM_LABEL[platform as keyof typeof PLATFORM_LABEL] ?? platform}</span>
              <code>{command}</code>
              <CopyButton text={command} />
            </div>
          ))}
          {status.rootlessHint && <div>{status.rootlessHint}</div>}
        </div>
      )}
      {error && <div className="errors">{error}</div>}
    </div>
  );
}

function ContainersTab({ settings, onSettings }: {
  settings: SettingsView | null; onSettings: (s: SettingsView) => void;
}) {
  const [errors, setErrors] = useState("");
  const [saving, setSaving] = useState("");

  const save = async (patch: Partial<SettingsView>) => {
    setSaving(Object.keys(patch).join(",")); setErrors("");
    try { onSettings(await putSettings(patch)); }
    catch (e) { setErrors(settingsErrText(e)); }
    finally { setSaving(""); }
  };
  return (
    <section className="set-sec">
      <h3>Runtime &amp; Git</h3>
      <ScopeCaption text="Server · all projects" />
      <p className="set-help">Changes are saved immediately. Nodes run in isolated containers unless a graph asks for host execution.</p>
      <PodmanCard />
      {!settings && <div className="set-note">Loading settings…</div>}
      {settings && <>
        <div className="set-row" id="settings-default-runtime">
          <div className="set-row-label"><div className="set-row-name">Default agent runtime</div><div className="set-help">New and unconfigured agent nodes use Pi by default.</div></div>
          <div className="set-row-ctl"><select aria-label="Default agent runtime" value={settings.defaultNodeRuntime ?? "pi"} disabled={!!saving}
            onChange={(e) => void save({ defaultNodeRuntime: e.target.value as RuntimeId })}>
            {RUNTIME_IDS.map((id) => <option key={id} value={id}>{RUNTIME_LABELS[id]}</option>)}
          </select></div>
        </div>
        <div className="set-row" id="settings-pr-backend" style={{ scrollMarginTop: 12 }}>
          <div className="set-row-label">
            <div className="set-row-name">PR backend</div>
            <div className="set-help">Auto uses GitHub PRs when the project has a GitHub remote and <code>gh</code> is signed in; otherwise it records PRs locally.</div>
          </div>
          <div className="set-row-ctl">
            <select aria-label="PR backend" value={settings.prBackend ?? "auto"}
              disabled={!!saving} onChange={(e) => void save({ prBackend: e.target.value as PrBackend })}>
              {PR_BACKENDS.map((b) => <option key={b} value={b}>{PR_LABEL[b]}</option>)}
            </select>
          </div>
        </div>
      </>}
      {errors && <div className="errors">{errors}</div>}
    </section>
  );
}

/* ===================== Environment doctor ===================== */

export function DoctorTab({ projectId }: { projectId?: string | null }) {
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const check = useCallback(async (refresh = false) => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setChecking(true); setError("");
    try {
      const next = await getDoctor(projectId, refresh, controller.signal);
      if (!controller.signal.aborted) setReport(next);
    } catch (e) { if (!controller.signal.aborted) setError(settingsErrText(e)); }
    finally { if (!controller.signal.aborted) setChecking(false); }
  }, [projectId]);
  // A project switch must always re-check: abort the old request instead of skipping the new one.
  useEffect(() => {
    void check();
    return () => inFlight.current?.abort();
  }, [check]);

  return (
    <section className="set-sec">
      <h3>Environment doctor</h3>
      <ScopeCaption text="Server · this project's repository" />
      <p className="set-help">Checks the tools, paths and project repository Graphview needs. Warnings are optional features or setup that only some graphs use.</p>
      <div className="set-actions">
        <button type="button" className="sm" disabled={checking} onClick={() => void check(true)}>{checking ? "Checking…" : "Re-check"}</button>
        {report && <span className={`pill${report.ok ? " ok" : " bad"}`}>{report.ok ? "No failures" : "Needs attention"}</span>}
      </div>
      {error && <div className="errors">{error}</div>}
      {!report && !error && <div className="set-note">Checking the environment…</div>}
      {report?.checks.map((ch) => (
        <div className="set-card" key={ch.id}>
          <div className="set-card-head">
            <div className="set-card-title">{ch.label}</div>
            <span className={`pill${ch.status === "ok" ? " ok" : ch.status === "fail" ? " bad" : ""}`}>
              {ch.status === "ok" ? "OK" : ch.status === "warn" ? "Warning" : "Failed"}
            </span>
          </div>
          <div className="set-help">{ch.detail}</div>
          {ch.hint && <div className="set-warn">{ch.hint}</div>}
        </div>
      ))}
    </section>
  );
}

/* ===================== Endpoints ===================== */

const API_LABEL: Record<EndpointApi, string> = {
  "openai-completions": "OpenAI-compatible (chat completions)",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

function EndpointsSection({ endpoints, loaded, onChanged }: { endpoints: CustomEndpoint[]; loaded: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState<CustomEndpoint | "new" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; message: string } | "testing">>({});
  const [error, setError] = useState("");

  const test = async (id: string) => {
    setResults((r) => ({ ...r, [id]: "testing" }));
    try { const t = await testEndpoint(id); setResults((r) => ({ ...r, [id]: t })); }
    catch (e) { setResults((r) => ({ ...r, [id]: { ok: false, message: settingsErrText(e) } })); }
  };
  const remove = async (id: string) => {
    setError("");
    try { await deleteEndpoint(id); setConfirm(null); onChanged(); }
    catch (e) { setError(settingsErrText(e)); }
  };

  if (editing) {
    return (
      <EndpointForm key={editing === "new" ? "new" : editing.id} initial={editing === "new" ? null : editing}
        onChanged={onChanged} onClose={() => setEditing(null)} />
    );
  }
  return (
    <section className="set-sec">
      <p className="set-help">
        Connect any server that speaks a supported chat API. For OpenCode Go or Zen, use Connect a provider above instead.
      </p>
      {error && <div className="errors">{humanizeSettingsError(error)}</div>}
      {!loaded && <div className="set-note">Loading…</div>}
      {loaded && endpoints.length === 0 && <div className="set-note">No custom endpoints yet.</div>}
      {endpoints.map((ep) => {
        const res = results[ep.id];
        return (
          <div className="set-card" key={ep.id}>
            <div className="set-card-head">
              <div className="set-card-title">{ep.name}</div>
              <span className="pill">{ep.models.length} model{ep.models.length === 1 ? "" : "s"}</span>
              {ep.hasKey && <span className="pill ok">key saved</span>}
              {ep.keyless && <span className="pill">no key</span>}
            </div>
            <div className="set-url" title={ep.baseUrl}>{ep.baseUrl}</div>
            <div className="set-actions">
              <button type="button" className="sm" disabled={res === "testing"} onClick={() => void test(ep.id)}>{res === "testing" ? "Testing…" : "Test"}</button>
              <button type="button" className="sm" onClick={() => setEditing(ep)}>Edit</button>
              {confirm === ep.id ? (
                <>
                  <span className="set-help">Delete this endpoint?</span>
                  <button type="button" className="sm danger" onClick={() => void remove(ep.id)}>Delete</button>
                  <button type="button" className="sm" onClick={() => setConfirm(null)}>Keep</button>
                </>
              ) : (
                <button type="button" className="sm" onClick={() => setConfirm(ep.id)}>Delete</button>
              )}
            </div>
            {res && res !== "testing" && <div className={res.ok ? "set-ok" : "errors"}>{res.ok ? "Works: " : ""}{res.message}</div>}
          </div>
        );
      })}
      <div className="set-actions">
        <button type="button" className="sm primary" onClick={() => setEditing("new")}>Add endpoint</button>
      </div>
    </section>
  );
}

type ModelDraft = EndpointModel & { detectedImages?: boolean };

function EndpointForm({ initial, onChanged, onClose }: { initial: CustomEndpoint | null; onChanged: () => void; onClose: () => void }) {
  const [id, setId] = useState<string | null>(initial?.id ?? null); // set once the endpoint exists on the server
  const [saved, setSaved] = useState(initial ? { baseUrl: initial.baseUrl, api: initial.api } : null); // last persisted values; refreshed by persist()
  const [name, setName] = useState(initial?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [api, setApi] = useState<EndpointApi>(initial?.api ?? "openai-completions");
  const [keyless, setKeyless] = useState(initial?.keyless ?? false);
  const [models, setModels] = useState<ModelDraft[]>(initial?.models.length ? initial.models.map((m) => ({ ...m })) : [{ id: "" }]);
  const [hasKey, setHasKey] = useState(initial?.hasKey ?? false);
  const [keyMode, setKeyMode] = useState<"keep" | "set" | "remove">(initial?.hasKey ? "keep" : "set");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"" | "save" | "test" | "fetch">("");
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  const cleanModels = () =>
    models.map(({ detectedImages: _detectedImages, ...m }) => ({ ...m, id: m.id.trim(), name: m.name?.trim() || undefined })).filter((m) => m.id);

  /** Create or update; returns the endpoint id. */
  const persist = async (): Promise<string> => {
    const body = { name: name.trim(), baseUrl: baseUrl.trim(), api, keyless, models: cleanModels() };
    let ep: CustomEndpoint;
    if (id) {
      ep = await updateEndpoint(id, { ...body, ...(keyMode === "set" && key.trim() ? { apiKey: key.trim() } : keyMode === "remove" ? { apiKey: null } : {}) });
    } else {
      ep = await createEndpoint({ ...body, ...(keyMode === "set" && key.trim() ? { apiKey: key.trim() } : {}) });
    }
    setId(ep.id); setSaved({ baseUrl: ep.baseUrl, api: ep.api }); setHasKey(ep.hasKey);
    setKey(""); setKeyMode(ep.hasKey ? "keep" : "set");
    onChanged();
    return ep.id;
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (imeComposing || busy) return;
    setBusy("save"); setError(""); setInfo("");
    try { await persist(); onClose(); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(""); }
  };

  const test = async () => {
    if (busy) return;
    setBusy("test"); setError(""); setResult(null); setInfo("");
    try { const eid = await persist(); setResult(await testEndpoint(eid)); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(""); }
  };

  const fetchModels = async () => {
    if (busy) return;
    if (!baseUrl.trim()) { setError("Enter the base URL first."); return; }
    setBusy("fetch"); setError(""); setInfo(""); setResult(null);
    try {
      const r = await probeEndpoint(endpointProbeInput({
        id, saved, baseUrl, api,
        apiKey: keyMode === "set" && key.trim() ? key.trim() : undefined,
        useStoredKey: keyMode === "keep" || (keyMode === "set" && !key.trim()),
      }));
      const have = new Set(models.map((m) => m.id.trim()));
      const added = r.models.filter((m) => !have.has(m));
      setModels((cur) => [...cur.filter((m) => m.id.trim()), ...added.map((m) => ({ id: m, ...(r.details?.[m]?.images !== undefined ? { images: r.details[m].images, detectedImages: true } : {}) }))]);
      setInfo(r.models.length ? `Found ${r.models.length} model${r.models.length === 1 ? "" : "s"}${added.length ? `, added ${added.length}` : ", all already listed"}.` : "The server listed no models. Add them by hand.");
    } catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(""); }
  };

  const setModel = (i: number, patch: Partial<ModelDraft>) =>
    setModels((cur) => cur.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const canSave = name.trim() && baseUrl.trim() && models.some((m) => m.id.trim());

  return (
    <form className="set-sec set-form" onSubmit={(e) => void save(e)}>
      <h3>{initial ? `Edit ${initial.name}` : "Add endpoint"}</h3>
      <p className="set-help">
        Examples: LM Studio (<code>http://localhost:1234/v1</code>), Ollama (<code>http://localhost:11434/v1</code>),
        or any OpenAI-compatible URL. OpenCode Go and Zen are built in; use Connect a provider above for them.
      </p>
      <label className="set-field">
        <span>Name</span>
        <input className="txt" value={name} autoFocus={!initial} placeholder="LM Studio" onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="set-field">
        <span>Base URL</span>
        <input className="txt" value={baseUrl} spellCheck={false} placeholder="http://localhost:1234/v1" onChange={(e) => setBaseUrl(e.target.value)} />
      </label>
      <label className="set-field">
        <span>API type</span>
        <select value={api} onChange={(e) => setApi(e.target.value as EndpointApi)}>
          {(Object.keys(API_LABEL) as EndpointApi[]).map((a) => <option key={a} value={a}>{API_LABEL[a]}</option>)}
        </select>
      </label>
      <div className="set-field">
        <span>API key <em>(optional)</em></span>
        {keyMode === "keep" && hasKey ? (
          <div className="set-inline">
            <span className="pill ok">key saved</span>
            <button type="button" className="sm" onClick={() => { setKeyMode("set"); setKey(""); }}>Replace</button>
            <button type="button" className="sm" onClick={() => setKeyMode("remove")}>Remove</button>
          </div>
        ) : keyMode === "remove" ? (
          <div className="set-inline">
            <span className="set-help">The saved key will be removed when you save.</span>
            <button type="button" className="sm" onClick={() => setKeyMode("keep")}>Undo</button>
          </div>
        ) : (
          <div className="set-inline">
            <input className="txt" type="password" autoComplete="off" spellCheck={false} value={key} placeholder="Hidden after saving"
              aria-label="API key" onChange={(e) => setKey(e.target.value)} />
            {hasKey && <button type="button" className="sm" onClick={() => { setKeyMode("keep"); setKey(""); }}>Keep saved key</button>}
          </div>
        )}
        <label className="chk set-chk">
          <input type="checkbox" checked={keyless} onChange={(e) => setKeyless(e.target.checked)} />
          No key needed (local server)
        </label>
      </div>

      <div className="set-field">
        <span>Models</span>
        <div className="set-models">
          {models.map((m, i) => (
            <div className="set-model" key={i}>
              <input className="txt" value={m.id} spellCheck={false} placeholder="Model ID, e.g. gpt-4o-mini" aria-label="Model id" onChange={(e) => setModel(i, { id: e.target.value, ...(m.detectedImages ? { images: undefined, detectedImages: false } : {}) })} />
              <input className="txt" value={m.name ?? ""} placeholder="display name (optional)" aria-label="Display name" onChange={(e) => setModel(i, { name: e.target.value })} />
              <label className="set-img" title="Turn on if this model can read screenshot images.">
                <input type="checkbox" checked={!!m.images} onChange={(e) => setModel(i, { images: e.target.checked, detectedImages: false })} />
                Vision {m.detectedImages && <span className="set-help">detected</span>}
              </label>
              <button type="button" className="iconbtn" aria-label="Remove model" title="Remove"
                onClick={() => setModels((cur) => (cur.length > 1 ? cur.filter((_, j) => j !== i) : [{ id: "" }]))}>
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
              </button>
            </div>
          ))}
        </div>
        <div className="set-actions">
          <button type="button" className="sm" onClick={() => setModels((cur) => [...cur, { id: "" }])}>+ Add model</button>
          <button type="button" className="sm" disabled={!!busy} onClick={() => void fetchModels()}>{busy === "fetch" ? "Fetching…" : "Fetch models"}</button>
        </div>
        <div className="set-help">Vision: turn on if this model can read screenshot images.</div>
        {info && <div className="set-help">{info}</div>}
      </div>

      {error && <div className="errors">{humanizeSettingsError(error)}</div>}
      {result && <div className={result.ok ? "set-ok" : "errors"}>{result.ok ? "Works: " : ""}{result.message}</div>}
      <div className="set-actions set-footer">
        <button type="button" className="sm" disabled={!!busy || !canSave} title="Saves the endpoint, then sends a short test message" onClick={() => void test()}>
          {busy === "test" ? "Testing…" : "Save & test"}
        </button>
        <span className="spacer" />
        <button type="button" className="sm" onClick={onClose}>Cancel</button>
        <button type="submit" className="sm primary" disabled={!!busy || !canSave}>{busy === "save" ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}

/* ===================== Skills ===================== */

/**
 * Skills are folders of markdown instructions. Globals apply everywhere; project skills replace a global
 * skill of the same name. Both lists are loaded here and refreshed after every change.
 */
/** Project secrets: values are write-only, so the list only ever shows names. */
function SecretsTab({ projectId }: { projectId: string | null }) {
  const [names, setNames] = useState<string[] | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    try {
      const listed = await listSecrets(projectId);
      setNames(Array.isArray(listed?.names) ? listed.names : []);
      setError("");
    }
    catch (e) { setError(settingsErrText(e)); }
  }, [projectId]);
  useEffect(() => { void reload(); }, [reload]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim() || !value) return;
    setBusy(true);
    try {
      await putSecret(projectId, name.trim(), value);
      setName(""); setValue("");
      await reload();
    } catch (err) { setError(settingsErrText(err)); }
    finally { setBusy(false); }
  };
  const remove = async (n: string) => {
    try { await deleteSecret(projectId, n); await reload(); }
    catch (e) { setError(settingsErrText(e)); }
  };
  return <>
    <h3>Secrets</h3>
    <ScopeCaption text="Stored outside the repo, in this project's data folder (mode 0600). A node only gets the secret names it declares." />
    {error && <div className="errors">{error}</div>}
    <form className="f" onSubmit={save}>
      <span>Add or replace a secret</span>
      <div className="mount-row">
        <input className="txt" aria-label="Secret name" placeholder="NAME" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="txt" type="password" aria-label="Secret value" placeholder="value (write-only)" value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="submit" className="sm" disabled={busy || !name.trim() || !value}>Save</button>
      </div>
      <span className="hint">Values are never shown again after saving, and never returned by the API.</span>
    </form>
    {names === null ? <div className="set-note">Loading…</div>
      : names.length === 0 ? <div className="set-note">No secrets stored yet.</div>
        : <div className="f"><span>Stored names</span>
            {names.map((n) => (
              <div className="mount-row" key={n}>
                <span className="pill">{n}</span>
                <span className="hint">value hidden</span>
                <button type="button" className="sm" onClick={() => void remove(n)}>Remove</button>
              </div>
            ))}
          </div>}
  </>;
}

export function SkillsTab({ currentProject }: { currentProject: string | null }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState(currentProject ?? "");
  const [globals, setGlobals] = useState<Skill[] | null>(null);
  const [locals, setLocals] = useState<Skill[] | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<{ scope: SkillScope; skill: Skill | "new" } | null>(null);
  const [status, setStatus] = useState<Record<string, "saving" | "saved" | "failed" | undefined>>({});
  const [statusErrors, setStatusErrors] = useState<Record<string, string | undefined>>({});
  const [confirm, setConfirm] = useState<string | null>(null);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout> | undefined>>({});
  useEffect(() => () => { Object.values(timers.current).forEach((t) => t && clearTimeout(t)); }, []);

  useEffect(() => {
    api.projects().then((list) => {
      const usable = list.filter((p) => !p.missing);
      setProjects(usable);
      setProject((cur) => (cur && usable.some((p) => p.id === cur) ? cur : usable[0]?.id ?? ""));
    }).catch((e) => setError(skillsErrText(e)));
  }, []);

  // A reload may only apply its result if it is the newest one AND still belongs to the selected
  // project: switching projects (or a slow first request) must never overwrite the current list.
  const projectRef = useRef(project);
  projectRef.current = project;
  const reloadSeq = useRef(0);
  const reload = useCallback(async () => {
    // A remove/reset reload started from the previous project's closure must not touch this project.
    if (project !== projectRef.current) return;
    const seq = ++reloadSeq.current;
    if (!project) { setGlobals([]); setLocals([]); setError(""); return; }
    const mine = () => seq === reloadSeq.current && project === projectRef.current;
    setError("");
    setGlobals(null); setLocals(null);
    try {
      const [g, l] = await Promise.all([globalSkills.list(), projectSkills(`/api/projects/${encodeURIComponent(project)}`).listProject()]);
      if (!mine()) return;
      setGlobals(g); setLocals(l);
    } catch (e) { if (mine()) setError(skillsErrText(e)); }
  }, [project]);
  useEffect(() => { void reload(); }, [reload]);

  const client: ProjectSkillsApi = projectSkills(`/api/projects/${encodeURIComponent(project)}`);
  const globalNames = new Set(globals?.map((s) => s.name) ?? []);

  /** Immediate save of a flag, with Saving…/Saved like ModelsTab. */
  const setFlag = async (scope: SkillScope, skill: Skill, value: boolean, kind: "default" | "architect") => {
    const key = `${scope}:${skill.name}:${kind}`;
    setStatus((s) => ({ ...s, [key]: "saving" }));
    setStatusErrors((s) => ({ ...s, [key]: undefined }));
    try {
      const api = scope === "global" ? globalSkills : client;
      const saved = kind === "default" ? await api.setDefault(skill.name, value) : await api.setArchitect(skill.name, value);
      // Toggling either side of the mutually exclusive pair changes both flags.
      const merge = (list: Skill[] | null): Skill[] | null => list?.map((s) => (s.name === saved.name ? { ...s, ...saved } : s)) ?? list;
      if (scope === "global") setGlobals(merge); else setLocals(merge);
      setStatus((s) => ({ ...s, [key]: "saved" }));
      clearTimeout(timers.current[key]);
      timers.current[key] = setTimeout(() => setStatus((s) => ({ ...s, [key]: undefined })), 2500);
    } catch (e) {
      setStatus((s) => ({ ...s, [key]: "failed" }));
      setStatusErrors((s) => ({ ...s, [key]: skillsErrText(e) }));
    }
  };
  const setDefault = (scope: SkillScope, skill: Skill, value: boolean) => void setFlag(scope, skill, value, "default");
  const setArchitect = (scope: SkillScope, skill: Skill, value: boolean) => void setFlag(scope, skill, value, "architect");

  const remove = async (scope: SkillScope, skill: Skill) => {
    setError("");
    try {
      if (scope === "global") await globalSkills.remove(skill.name); else await client.remove(skill.name);
      setConfirm(null);
      await reload();
    } catch (e) { setError(skillsErrText(e)); }
  };

  const reset = async (scope: SkillScope, skill: Skill) => {
    setError("");
    try {
      if (scope === "global") await globalSkills.reset(skill.name); else await client.reset(skill.name);
      setConfirm(null);
      await reload();
    } catch (e) { setError(skillsErrText(e)); }
  };

  if (editing) {
    return (
      <SkillForm key={`${editing.scope}:${editing.skill === "new" ? "new" : editing.skill.name}`}
        scope={editing.scope} initial={editing.skill === "new" ? null : editing.skill} client={client}
        projectName={projects.find((p) => p.id === project)?.name ?? null}
        onDone={() => { setEditing(null); void reload(); }} onClose={() => setEditing(null)} />
    );
  }

  return (
    <section className="set-sec">
      <h3>Skills</h3>
      <p className="set-help">Skills are extra instructions. Tick where each applies. Built-in skills are read-only — editing one saves your copy.</p>
      {error && <div className="errors">{error}</div>}
      {!project && <div className="set-note">Add a project to manage project skills.</div>}
      {project && (
        <>
          <div className="set-card">
            <div className="set-card-head">
              <div className="set-card-title">Global skills</div>
              <span className="pill">all projects</span>
            </div>
            <div className="set-help">Stored in your Graphview config, available in every project.</div>
            {globals === null && (error ? <div className="set-note">Could not load global skills.</div> : <div className="set-note">Loading…</div>)}
            {globals?.length === 0 && <div className="set-note">No global skills yet.</div>}
            {globals?.map((s) => (
              <SkillCard key={s.name} skill={s} scope="global" overrides={false}
                defaultStatus={status[`global:${s.name}:default`]} architectStatus={status[`global:${s.name}:architect`]}
                defaultError={statusErrors[`global:${s.name}:default`]} architectError={statusErrors[`global:${s.name}:architect`]}
                error={statusErrors[`global:${s.name}`]} confirm={confirm === `global:${s.name}`}
                onConfirm={() => setConfirm(`global:${s.name}`)} onCancel={() => setConfirm(null)}
                onDefault={(v) => setDefault("global", s, v)} onArchitect={(v) => setArchitect("global", s, v)}
                onReset={() => void reset("global", s)} onRemove={() => void remove("global", s)}
                onEdit={() => setEditing({ scope: "global", skill: s })} />
            ))}
            <div className="set-actions"><button type="button" className="sm primary" onClick={() => setEditing({ scope: "global", skill: "new" })}>New skill</button></div>
          </div>
          <div className="set-card">
            <div className="set-card-head">
              <div className="set-card-title">Project skills</div>
              <label className="set-skill-project">
                <span>Project</span>
                <select value={project} aria-label="Project for skills" onChange={(e) => { setProject(e.target.value); setConfirm(null); }}>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            </div>
            <div className="set-help">Only in this project. A project skill with a global name overrides it here.</div>
            {locals === null && (error ? <div className="set-note">Could not load project skills.</div> : <div className="set-note">Loading…</div>)}
            {locals?.length === 0 && <div className="set-note">No project skills yet.</div>}
            {locals?.map((s) => (
              <SkillCard key={s.name} skill={s} scope="project" overrides={globalNames.has(s.name)}
                defaultStatus={status[`project:${s.name}:default`]} architectStatus={status[`project:${s.name}:architect`]}
                defaultError={statusErrors[`project:${s.name}:default`]} architectError={statusErrors[`project:${s.name}:architect`]}
                error={statusErrors[`project:${s.name}`]} confirm={confirm === `project:${s.name}`}
                onConfirm={() => setConfirm(`project:${s.name}`)} onCancel={() => setConfirm(null)}
                onDefault={(v) => setDefault("project", s, v)} onArchitect={(v) => setArchitect("project", s, v)}
                onReset={() => void reset("project", s)} onRemove={() => void remove("project", s)}
                onEdit={() => setEditing({ scope: "project", skill: s })} />
            ))}
            <div className="set-actions"><button type="button" className="sm primary" onClick={() => setEditing({ scope: "project", skill: "new" })}>New skill</button></div>
          </div>
        </>
      )}
    </section>
  );
}

function SkillCard({ skill, scope, overrides, defaultStatus, architectStatus, defaultError, architectError, error, confirm, onConfirm, onCancel, onDefault, onArchitect, onRemove, onReset, onEdit }: {
  skill: Skill; scope: SkillScope; overrides: boolean;
  defaultStatus?: "saving" | "saved" | "failed"; architectStatus?: "saving" | "saved" | "failed";
  defaultError?: string; architectError?: string; error?: string; confirm: boolean;
  onConfirm: () => void; onCancel: () => void; onDefault: (value: boolean) => void;
  onArchitect: (value: boolean) => void; onRemove: () => void; onReset: () => void; onEdit: () => void;
}) {
  const label = (s?: "saving" | "saved" | "failed") =>
    <span className={`set-saved${s ? ` ${s}` : ""}`} role="status" aria-live="polite">
      {s === "saving" ? "Saving…" : s === "saved" ? "Saved" : s === "failed" ? "Failed" : ""}
    </span>;
  const readonly = skill.source === "agents" || skill.source === "builtin";
  return (
    <div className="set-skill-card">
      <div className="set-card-head">
        <div className="set-card-title"><code>{skill.name}</code></div>
        <span className="pill">{scope}</span>
        {overrides && <span className="pill ok">overrides global</span>}
        {skill.default && <span className="pill">default</span>}
        {skill.architect && <span className="pill">Architect</span>}
        {skill.source === "agents" && <span className="pill" title="Read-only: edit this file in .agents/skills">.agents</span>}
        {skill.source === "builtin" && <span className="pill" title="Built into Graphview; editing saves a managed global copy">Built-in</span>}
      </div>
      <div className="set-help">{skill.description}</div>
      <div className="set-row">
        <div className="set-row-label">
          <div className="set-row-name">Use on every node</div>
        </div>
        <div className="set-row-ctl">
          <input type="checkbox" checked={!!skill.default} aria-label={`Use ${skill.name} on every node`}
            disabled={!!skill.architect} onChange={(e) => onDefault(e.target.checked)} />
          {label(defaultStatus)}
        </div>
        {defaultError && <div className="errors set-row-err">{defaultError}</div>}
      </div>
      <div className="set-row">
        <div className="set-row-label">
          <div className="set-row-name">Load for the Architect</div>
        </div>
        <div className="set-row-ctl">
          <input type="checkbox" checked={!!skill.architect} aria-label={`Load ${skill.name} for the Architect`}
            disabled={!!skill.default} onChange={(e) => onArchitect(e.target.checked)} />
          {label(architectStatus)}
        </div>
        {architectError && <div className="errors set-row-err">{architectError}</div>}
      </div>
      <div className="set-actions">
        <button type="button" className="sm" onClick={onEdit}>Edit</button>
        {skill.overridesBuiltin && <button type="button" className="sm" onClick={onReset}>Reset to built-in</button>}
        {readonly ? (
          <button type="button" className="sm" disabled title={skill.source === "builtin" ? "Built into Graphview; reset a managed copy to restore it" : "Managed in .agents/skills; edit or delete the file there"}>Delete</button>
        ) : confirm ? (
          <>
            <span className="set-help">Delete this skill?</span>
            <button type="button" className="sm danger" onClick={onRemove}>Delete</button>
            <button type="button" className="sm" onClick={onCancel}>Keep</button>
          </>
        ) : <button type="button" className="sm" onClick={onConfirm}>Delete</button>}
      </div>
    </div>
  );
}

/** Create or edit one skill. The name is validated live and locked on edit (the URL carries the name). */
function SkillForm({ scope, initial, client, projectName, onDone, onClose }: {
  scope: SkillScope; initial: Skill | null; client: ProjectSkillsApi; projectName?: string | null; onDone: () => void; onClose: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [content, setContent] = useState(initial?.content ?? "");
  const [isDefault, setIsDefault] = useState(initial?.default ?? false);
  const [isArchitect, setIsArchitect] = useState(initial?.architect ?? false);
  const [formScope, setFormScope] = useState<SkillScope>(initial?.source === "builtin" ? "global" : scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameError = name && !SKILL_NAME_RE.test(name)
    ? "Use lowercase letters, digits and hyphens; start with a letter or digit (max 64 characters)."
    : "";
  const descError = description.length > 300 ? "Description must be at most 300 characters." : "";
  const canSave = !!name.trim() && !nameError && !!description.trim() && !descError;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (imeComposing || !canSave || busy || !name.trim() || !description.trim()) return;
    setBusy(true); setError("");
    const input: SkillInput = { name: name.trim(), description: description.trim(), default: isDefault, architect: isArchitect, content };
    try {
      if (formScope === "global") await globalSkills.save(input); else await client.save(input);
      onDone();
    } catch (er) { setError(skillsErrText(er)); }
    finally { setBusy(false); }
  };

  return (
    <form className="set-sec set-form" onSubmit={(e) => void save(e)} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <h3>{initial ? `Edit ${initial.name}` : "New skill"}</h3>
      {!initial && <ScopeCaption text={formScope === "project" ? `Project · ${projectName ?? "This project"}` : "Global · all projects"} />}
      <p className="set-help">A skill is a short description plus markdown instructions for the agent. The body is stored byte-for-byte.</p>
      <label className="set-field">
        <span>Name <em>(lowercase slug)</em></span>
        <input className="txt" value={name} spellCheck={false} autoFocus={!initial} placeholder="code-review" disabled={!!initial}
          aria-label="Skill name" onChange={(e) => setName(e.target.value)} />
        {nameError && <span className="errors">{nameError}</span>}
      </label>
      <label className="set-field">
        <span>Description</span>
        <input className="txt" value={description} placeholder="What this skill helps with" aria-label="Skill description"
          onChange={(e) => setDescription(e.target.value)} />
        {descError && <span className="errors">{descError}</span>}
      </label>
      {(!initial || initial.source === "builtin") && (
        <label className="set-field">
          <span>Scope</span>
          <select value={formScope} aria-label="Skill scope" onChange={(e) => setFormScope(e.target.value as SkillScope)}>
            <option value="global">Global (all projects)</option>
            <option value="project">Project (this project only)</option>
          </select>
        </label>
      )}
      <label className="set-field">
        <span>Instructions (markdown)</span>
        <textarea className="set-skill-body" value={content} spellCheck={false} placeholder={"# How to use this skill\n\nStep-by-step instructions for the agent…"}
          aria-label="Skill instructions" onChange={(e) => setContent(e.target.value)} />
      </label>
      <label className="chk set-chk">
        <input type="checkbox" checked={isDefault} disabled={isArchitect} onChange={(e) => setIsDefault(e.target.checked)} />
        Use on every node
      </label>
      <label className="chk set-chk">
        <input type="checkbox" checked={isArchitect} disabled={isDefault} onChange={(e) => setIsArchitect(e.target.checked)} />
        Load for the Architect
      </label>
      {error && <div className="errors">{error}</div>}
      <div className="set-actions set-footer">
        <span className="spacer" />
        <button type="button" className="sm" onClick={onClose}>Cancel</button>
        <button type="submit" className="sm primary" disabled={!canSave || busy}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}

/* ===================== Knowledge ===================== */

/**
 * Project knowledge: constitution rules and facts the user approves. They are injected into every
 * Architect prompt and node. AGENTS.md/CLAUDE.md import goes through the graph's Architect, which
 * proposes entries that still need approval (they show up in the Architect panel).
 */
export function KnowledgeTab({ currentProject }: { currentProject: string | null }) {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState(currentProject ?? "");
  const [entries, setEntries] = useState<KnowledgeEntry[] | null>(null);
  const [graphs, setGraphs] = useState<GraphSummary[]>([]);
  const [importGraph, setImportGraph] = useState("");
  const [error, setError] = useState("");
  const [importStatus, setImportStatus] = useState("");
  const [editing, setEditing] = useState<KnowledgeEntry | "new" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  useEffect(() => {
    api.projects().then((list) => {
      const usable = list.filter((p) => !p.missing);
      setProjects(usable);
      setProject((cur) => (cur && usable.some((p) => p.id === cur) ? cur : usable[0]?.id ?? ""));
    }).catch((e) => setError(knowledgeErrText(e)));
  }, []);

  const client = useMemo(() => project ? projectKnowledge(`/api/projects/${encodeURIComponent(project)}`) : null, [project]);
  const reload = useCallback(async () => {
    if (!client) { setEntries([]); return; }
    setError("");
    try {
      const [list, gs] = await Promise.all([client.list(), projectApi(project).graphs()]);
      setEntries(Array.isArray(list) ? list : []);
      const graphList = Array.isArray(gs) ? gs : [];
      setGraphs(graphList);
      setImportGraph((cur) => (cur && graphList.some((g) => g.name === cur) ? cur : graphList[0]?.name ?? ""));
    } catch (e) { setError(knowledgeErrText(e)); }
  }, [client, project]);
  useEffect(() => { setEntries(null); setEditing(null); setConfirm(null); setImportStatus(""); void reload(); }, [reload]);

  const remove = async (id: string) => {
    if (!client) return;
    try { await client.remove(id); setConfirm(null); await reload(); }
    catch (e) { setError(knowledgeErrText(e)); }
  };
  const importFiles = async () => {
    if (!client || !importGraph) return;
    setImportStatus("Importing…"); setError("");
    try {
      const r = await client.importFiles(importGraph);
      setImportStatus(`Sent ${r.files.join(", ")} to the Architect: review its proposals in the Architect panel.`);
    } catch (e) { setImportStatus(""); setError(knowledgeErrText(e)); }
  };

  const group = (kind: KnowledgeEntry["kind"]) => entries?.filter((e) => e.kind === kind) ?? [];
  const card = (e: KnowledgeEntry) => (
    <div className="set-skill-card" key={e.id}>
      <div className="set-card-head">
        <div className="set-card-title"><code>{e.title}</code></div>
        <span className="pill">{e.kind}</span>
        {e.origin === "architect" && <span className="pill">Architect</span>}
      </div>
      <pre className="cmd"><code>{e.body}</code></pre>
      <div className="set-actions">
        <button type="button" className="sm" onClick={() => setEditing(e)}>Edit</button>
        {confirm === e.id ? (
          <>
            <span className="set-help">Delete this entry?</span>
            <button type="button" className="sm danger" onClick={() => void remove(e.id)}>Delete</button>
            <button type="button" className="sm" onClick={() => setConfirm(null)}>Keep</button>
          </>
        ) : <button type="button" className="sm" onClick={() => setConfirm(e.id)}>Delete</button>}
      </div>
    </div>
  );

  return (
    <section className="set-section">
      <h3>Knowledge</h3>
      <p className="set-help">Rules and facts you approve once. They are added to every Architect prompt and every node, so a project convention is followed without repeating it.</p>
      {error && <div className="errors">{error}</div>}
      {!project && <div className="set-note">Add a project to manage its knowledge.</div>}
      {project && (
        <>
          <div className="set-card">
            <div className="set-card-head">
              <div className="set-card-title">Project knowledge</div>
              <label className="set-skill-project">
                <span>Project</span>
                <select value={project} aria-label="Project for knowledge" onChange={(e) => { setProject(e.target.value); }}>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            </div>
            {entries === null && <div className="set-note">Loading…</div>}
            {entries?.length === 0 && <div className="set-note">No knowledge yet. Add a rule or import AGENTS.md.</div>}
            {entries && entries.length > 0 && <>
              <div className="set-card-title">Constitution (binding rules)</div>
              {group("constitution").length === 0 ? <div className="set-note">No rules yet.</div> : group("constitution").map(card)}
              <div className="set-card-title">Facts (context)</div>
              {group("fact").length === 0 ? <div className="set-note">No facts yet.</div> : group("fact").map(card)}
            </>}
            <div className="set-actions"><button type="button" className="sm primary" onClick={() => setEditing("new")}>New entry</button></div>
          </div>
          <div className="set-card">
            <div className="set-card-head"><div className="set-card-title">Import AGENTS.md / CLAUDE.md</div></div>
            <div className="set-help">Sends the project's instruction files to a graph's Architect, which proposes knowledge entries for your approval.</div>
            {graphs.length === 0
              ? <div className="set-note">Open a graph first: the import runs through its Architect.</div>
              : <div className="set-actions">
                  <label className="set-skill-project">
                    <span>Graph</span>
                    <select value={importGraph} aria-label="Graph for the import" onChange={(e) => setImportGraph(e.target.value)}>
                      {graphs.map((g) => <option key={g.name} value={g.name}>{g.title || g.name}</option>)}
                    </select>
                  </label>
                  <button type="button" className="sm" onClick={() => void importFiles()}>Import</button>
                  {importStatus && <span className="set-help" role="status">{importStatus}</span>}
                </div>}
          </div>
          {editing && client && <KnowledgeForm initial={editing === "new" ? null : editing} client={client}
            onDone={() => { setEditing(null); void reload(); }} onClose={() => setEditing(null)} />}
        </>
      )}
    </section>
  );
}

/** Create or edit one knowledge entry. The title is the identity: editing a title creates a new entry. */
function KnowledgeForm({ initial, client, onDone, onClose }: {
  initial: KnowledgeEntry | null; client: ReturnType<typeof projectKnowledge>; onDone: () => void; onClose: () => void;
}) {
  const [kind, setKind] = useState<KnowledgeEntry["kind"]>(initial?.kind ?? "constitution");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !title.trim() || !body.trim()) return;
    setBusy(true); setError("");
    try { await client.save({ kind, title: title.trim(), body } as KnowledgeInput); onDone(); }
    catch (er) { setError(knowledgeErrText(er)); }
    finally { setBusy(false); }
  };
  return (
    <form className="set-card" onSubmit={(e) => void save(e)} noValidate>
      <div className="set-card-head"><div className="set-card-title">{initial ? `Edit: ${initial.title}` : "New knowledge entry"}</div></div>
      <label className="set-field">
        <span>Kind</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as KnowledgeEntry["kind"])}>
          <option value="constitution">Rule (constitution: binding for every node and the Architect)</option>
          <option value="fact">Fact (background context)</option>
        </select>
      </label>
      <label className="set-field">
        <span>Title</span>
        <input className="txt" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Knowledge title" placeholder="Use tabs for indentation" />
      </label>
      <label className="set-field">
        <span>Body (markdown)</span>
        <textarea className="set-skill-body" value={body} onChange={(e) => setBody(e.target.value)} aria-label="Knowledge body" spellCheck={false} placeholder="One rule or fact, stated so it stands on its own." />
      </label>
      {error && <div className="errors">{error}</div>}
      <div className="set-actions set-footer">
        <span className="spacer" />
        <button type="button" className="sm" onClick={onClose}>Cancel</button>
        <button type="submit" className="sm primary" disabled={busy || !title.trim() || !body.trim()}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}

/* ===================== Automations ===================== */

const AUTOMATION_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function automationScheduleText(s: AutomationSchedule): string {
  if (s.type === "interval") return s.everyMinutes % 60 === 0 ? `Every ${s.everyMinutes / 60}h` : `Every ${s.everyMinutes} min`;
  const days = s.weekdays?.length ? ` (${[...s.weekdays].sort((a, b) => a - b).map((d) => AUTOMATION_WEEKDAYS[d]).join(", ")})` : "";
  return `Daily ${s.time}${days}`;
}

const automationWhen = (iso: string | null): string => {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

/** Scheduled graph runs for the selected project: list, toggle, run now, delete, and a create form. */
export function AutomationsTab({ projectId, projectName }: { projectId: string; projectName?: string | null }) {
  const [records, setRecords] = useState<AutomationRecord[] | null>(null);
  const [templates, setTemplates] = useState<LibrarySummary[]>([]);
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [graphs, setGraphs] = useState<GraphSummary[]>([]);
  const [graphsLoaded, setGraphsLoaded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [userEditedTarget, setUserEditedTarget] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [kind, setKind] = useState<"graph" | "template">("graph");
  const [targetName, setTargetName] = useState("");
  const [schedType, setSchedType] = useState<"interval" | "daily">("interval");
  const [everyMinutes, setEveryMinutes] = useState("60");
  const [dailyTime, setDailyTime] = useState("09:00");
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [goal, setGoal] = useState("");
  const [formError, setFormError] = useState("");
  const [tried, setTried] = useState(false);
  const [creating, setCreating] = useState(false);

  // JS validation always runs (the form is noValidate, so native checks never block submit);
  // errors reuse the server's checkAutomation copy and show inline once a submit was attempted.
  const scheduleCandidate: AutomationSchedule = schedType === "interval"
    ? { type: "interval", everyMinutes: Number(everyMinutes) }
    : { type: "daily", time: dailyTime, ...(weekdays.length && weekdays.length < 7 ? { weekdays: [...weekdays].sort((a, b) => a - b) } : {}) };
  const validationErrors = checkAutomation({
    name, projectId, enabled,
    target: { kind, name: targetName.trim() }, schedule: scheduleCandidate,
    ...(goal.trim() ? { goal: goal.trim() } : {}),
  });
  const fieldError = (prefix: string) => {
    const found = tried ? validationErrors.find((e) => e.startsWith(prefix)) : undefined;
    return found ? humanizeSettingsError(found) : undefined;
  };

  const reload = useCallback(async () => {
    try { setRecords(await listAutomations(projectId)); setError(""); }
    catch (e) { setError(settingsErrText(e)); }
  }, [projectId]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    listAutomationTemplates(projectId)
      .then(({ items }) => setTemplates(items))
      .catch(() => setTemplates([])) // fallback: the plain text target field below
      .finally(() => setTemplatesLoaded(true));
  }, [projectId]);
  useEffect(() => {
    projectApi(projectId).graphs()
      .then((list) => setGraphs(list))
      .catch(() => setGraphs([])) // fallback: the plain text target field below
      .finally(() => setGraphsLoaded(true));
  }, [projectId]);
  const showGraphSelect = kind === "graph" && graphsLoaded && graphs.length > 0
    && (!userEditedTarget || graphs.some((g) => g.name === targetName));
  const showTemplateSelect = kind === "template" && templatesLoaded && templates.length > 0
    && (!userEditedTarget || templates.some((t) => t.name === targetName));

  const replace = (rec: AutomationRecord) =>
    setRecords((cur) => (cur ? cur.map((r) => (r.id === rec.id ? rec : r)) : [rec]));

  const toggle = async (rec: AutomationRecord, value: boolean) => {
    setBusyId(rec.id); setError("");
    try { replace(await setAutomationEnabled(projectId, rec.id, value)); }
    catch (e) { setError(settingsErrText(e)); }
    finally { setBusyId(null); }
  };

  const runNow = async (rec: AutomationRecord) => {
    setBusyId(rec.id); setError("");
    try { replace(await runAutomationNow(projectId, rec.id)); }
    catch (e) { setError(settingsErrText(e)); }
    finally { setBusyId(null); }
  };

  const remove = async (rec: AutomationRecord) => {
    setBusyId(rec.id); setError("");
    try {
      await deleteAutomation(projectId, rec.id);
      setConfirm(null);
      setRecords((cur) => cur?.filter((r) => r.id !== rec.id) ?? null);
      if (editingId === rec.id) clearForm(); // the form must not keep saving to a deleted id
    } catch (e) { setError(settingsErrText(e)); }
    finally { setBusyId(null); }
  };

  const clearForm = () => {
    setEditingId(null); setName(""); setTargetName(""); setUserEditedTarget(false);
    setGoal(""); setTried(false); setFormError(""); setEnabled(true);
    setKind("graph"); setSchedType("interval"); setEveryMinutes("60"); setDailyTime("09:00"); setWeekdays([1, 2, 3, 4, 5]);
  };
  const startEdit = (rec: AutomationRecord) => {
    setEditingId(rec.id); setName(rec.name); setEnabled(rec.enabled);
    setKind(rec.target.kind); setTargetName(rec.target.name); setUserEditedTarget(false);
    setGoal(rec.goal ?? ""); setTried(false); setFormError("");
    if (rec.schedule.type === "interval") { setSchedType("interval"); setEveryMinutes(String(rec.schedule.everyMinutes)); }
    else { setSchedType("daily"); setDailyTime(rec.schedule.time); setWeekdays(rec.schedule.weekdays ?? []); }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (imeComposing || creating) return;
    setTried(true);
    setFormError("");
    if (validationErrors.length) return; // inline errors under the fields say what to fix
    setCreating(true);
    try {
      if (editingId) {
        const rec = await updateAutomation(projectId, editingId, {
          name: name.trim(), enabled,
          target: { kind, name: targetName.trim() }, schedule: scheduleCandidate,
          goal: goal.trim() ? goal.trim() : null,
        });
        replace(rec);
      } else {
        const rec = await createAutomation(projectId, {
          name: name.trim(), enabled,
          target: { kind, name: targetName.trim() }, schedule: scheduleCandidate,
          ...(goal.trim() ? { goal: goal.trim() } : {}),
        });
        setRecords((cur) => (cur ? [rec, ...cur] : [rec]));
      }
      clearForm();
    } catch (er) { setFormError(humanizeSettingsError(settingsErrText(er))); }
    finally { setCreating(false); }
  };

  return (
    <section className="set-sec">
      <h3>Automations</h3>
      <ScopeCaption text={`Project · ${projectName ?? "This project"}`} />
      <p className="set-help">Run a graph on a schedule.</p>
      {error && <div className="errors">{humanizeSettingsError(error)}</div>}
      {records === null && !error && <div className="set-note">Loading…</div>}
      {records?.length === 0 && <div className="set-note">No automations in this project yet.</div>}
      {records?.map((rec) => (
        <div className="set-card" key={rec.id}>
          <div className="set-card-head">
            <div className="set-card-title">{rec.name}</div>
            <span className="pill">{rec.target.kind === "graph" ? `Graph: ${rec.target.name}` : `Template: ${rec.target.name}`}</span>
            <span className={`pill${rec.enabled ? " ok" : ""}`}>{rec.enabled ? "enabled" : "disabled"}</span>
          </div>
          <div className="set-help">
            {automationScheduleText(rec.schedule)} · Next run: {automationWhen(rec.nextRunAt)}
          </div>
          {rec.goal && (
            <div className="set-help" title={rec.goal}
              style={{ display: "-webkit-box", WebkitLineClamp: 1, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
              Goal override: {rec.goal}
            </div>
          )}
          {rec.lastOutcome ? (
            <div className="set-help">
              Last run: {rec.lastOutcome.kind} · {automationWhen(rec.lastOutcome.at)}
              {rec.lastOutcome.graphName ? ` · graph "${rec.lastOutcome.graphName}"` : ""}
              {rec.lastOutcome.message ? ` — ${rec.lastOutcome.message}` : ""}
            </div>
          ) : <div className="set-help">Never run yet.</div>}
          <div className="set-row">
            <div className="set-row-label"><div className="set-row-name">Enabled</div></div>
            <div className="set-row-ctl">
              <input type="checkbox" checked={rec.enabled} disabled={busyId === rec.id}
                aria-label={`Enable ${rec.name}`} onChange={(e) => void toggle(rec, e.target.checked)} />
            </div>
          </div>
          <div className="set-actions">
            <button type="button" className="sm" disabled={busyId === rec.id} onClick={() => startEdit(rec)}>Edit</button>
            <button type="button" className="sm" disabled={busyId === rec.id} onClick={() => void runNow(rec)}>Run now</button>
            {confirm === rec.id ? (
              <>
                <span className="set-help">Delete this automation?</span>
                <button type="button" className="sm danger" disabled={busyId === rec.id} onClick={() => void remove(rec)}>Delete</button>
                <button type="button" className="sm" onClick={() => setConfirm(null)}>Keep</button>
              </>
            ) : (
              <button type="button" className="sm" onClick={() => setConfirm(rec.id)}>Delete</button>
            )}
          </div>
        </div>
      ))}

      <form className="set-form" noValidate onSubmit={(e) => void create(e)}>
        <h4>{editingId ? "Edit automation" : "New automation"}</h4>
        <label className="set-field">
          <span>Name</span>
          <input className="txt" value={name} placeholder="Nightly checks" aria-label="Automation name"
            onChange={(e) => setName(e.target.value)} />
          {fieldError("name") && <span className="errors">{fieldError("name")}</span>}
        </label>
        <label className="set-field">
          <span>Target</span>
          <select value={kind} aria-label="Target kind" onChange={(e) => { setKind(e.target.value as "graph" | "template"); setTargetName(""); setUserEditedTarget(false); }}>
            <option value="graph">Graph</option>
            <option value="template">Template</option>
          </select>
        </label>
        <label className="set-field">
          <span>{kind === "graph" ? "Graph name" : "Template name"}</span>
          {showGraphSelect ? (
            <select value={targetName} aria-label="Graph name" onChange={(e) => setTargetName(e.target.value)}>
              <option value="">Select a graph…</option>
              {graphs.map((g) => <option key={g.name} value={g.name}>{g.title?.trim() && g.title !== g.name ? `${g.title} (${g.name})` : g.name}</option>)}
            </select>
          ) : showTemplateSelect ? (
            <select value={targetName} aria-label="Template name" onChange={(e) => setTargetName(e.target.value)}>
              <option value="">Select a template…</option>
              {templates.map((t) => <option key={t.name} value={t.name}>{t.title?.trim() && t.title !== t.name ? `${t.title} (${t.name})` : t.name}</option>)}
            </select>
          ) : (
            <input className="txt" value={targetName} spellCheck={false}
              placeholder={kind === "graph" ? "my-graph" : "nightly-template"}
              aria-label={kind === "graph" ? "Graph name" : "Template name"}
              onChange={(e) => { setTargetName(e.target.value); setUserEditedTarget(true); }} />
          )}
          {fieldError("target") && <span className="errors">{fieldError("target")}</span>}
        </label>
        <label className="set-field">
          <span>Schedule</span>
          <select value={schedType} aria-label="Schedule type" onChange={(e) => setSchedType(e.target.value as "interval" | "daily")}>
            <option value="interval">Interval</option>
            <option value="daily">Daily</option>
          </select>
        </label>
        {schedType === "interval" ? (
          <label className="set-field">
            <span>Every (minutes, at least 15)</span>
            <input className="txt" type="number" min={15} step={15} value={everyMinutes} aria-label="Interval minutes"
              aria-invalid={!!fieldError("schedule.everyMinutes")}
              onChange={(e) => setEveryMinutes(e.target.value)} />
            {fieldError("schedule.everyMinutes") && <span className="errors">{fieldError("schedule.everyMinutes")}</span>}
          </label>
        ) : (
          <>
            <label className="set-field">
              <span>Time</span>
              <input className="txt" type="time" value={dailyTime} aria-label="Daily time"
                onChange={(e) => setDailyTime(e.target.value)} />
              {fieldError("schedule.time") && <span className="errors">{fieldError("schedule.time")}</span>}
            </label>
            <div className="set-field">
              <span>Weekdays <em>(none selected = every day)</em></span>
              <div className="set-actions">
                {AUTOMATION_WEEKDAYS.map((d, i) => (
                  <label key={d} className="chk set-chk">
                    <input type="checkbox" checked={weekdays.includes(i)}
                      onChange={(e) => setWeekdays((cur) => (e.target.checked ? [...cur, i] : cur.filter((n) => n !== i)))} />
                    {d}
                  </label>
                ))}
              </div>
              {fieldError("schedule.weekdays") && <span className="errors">{fieldError("schedule.weekdays")}</span>}
            </div>
          </>
        )}
        <label className="set-field">
          <span>Goal override <em>(optional, templates)</em></span>
          <textarea className="txt" value={goal} rows={3} placeholder="Overrides the template's goal for every run"
            aria-label="Goal override" onChange={(e) => setGoal(e.target.value)} />
          {fieldError("goal") && <span className="errors">{fieldError("goal")}</span>}
        </label>
        <label className="chk set-chk">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Enabled
        </label>
        {formError && <div className="errors">{formError}</div>}
        <div className="set-actions">
          <button type="submit" className="sm primary" disabled={creating}>
            {creating ? (editingId ? "Saving…" : "Creating…") : editingId ? "Save automation" : "Create automation"}
          </button>
          {editingId && <button type="button" className="sm" disabled={creating} onClick={clearForm}>Cancel edit</button>}
        </div>
      </form>
    </section>
  );
}
