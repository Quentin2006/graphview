import "./attachments.css";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  CustomEndpoint, EndpointApi, EndpointModel, LoginState, LoginType, ModelOption, ModelRole, ProviderStatus, SettingsView,
} from "./settingsApi.ts";
import {
  answerLogin, cancelLogin, createEndpoint, deleteEndpoint, deleteProviderCredential, getLogin, getProviders, getSettings,
  probeEndpoint, putProviderKey, putSettings, refreshModels, settingsErrText, startLogin, testEndpoint, updateEndpoint, useModels,
} from "./settingsApi.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import "./settings.css";

type Tab = "accounts" | "models" | "endpoints";

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>("accounts");
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [loadError, setLoadError] = useState("");
  const { models, refresh: reloadModels } = useModels();
  const downOnBackdrop = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);

  const reloadSettings = useCallback(async () => {
    try { setSettings(await getSettings()); setLoadError(""); }
    catch (e) { setLoadError(settingsErrText(e)); }
  }, []);
  useEffect(() => { void reloadSettings(); }, [reloadSettings]);

  /** Accounts or endpoints changed: the model list and "ready" flag may differ now. */
  const changed = useCallback(() => {
    void reloadSettings();
    void reloadModels();
  }, [reloadSettings, reloadModels]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) onClose(); };
    window.addEventListener("keydown", key);
    dialog.current?.focus();
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const tabs: { id: Tab; label: string }[] = [
    { id: "accounts", label: "Accounts" },
    { id: "models", label: "Models" },
    { id: "endpoints", label: "Endpoints" },
  ];
  const notReady = settings !== null && !settings.ready;

  return (
    <div className="set-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1} ref={dialog}>
        <nav className="set-tabs" aria-label="Settings sections">
          <div className="set-title">Settings</div>
          {tabs.map((t) => (
            <button key={t.id} type="button" className={`set-tab${tab === t.id ? " on" : ""}`} aria-current={tab === t.id}
              onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </nav>
        <div className="set-body">
          <button type="button" className="iconbtn set-x" aria-label="Close settings" title="Close" onClick={onClose}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
          </button>
          {loadError && <div className="errors">{loadError}</div>}
          {notReady && (
            <div className="set-warn">
              <b>No model is available yet.</b>{" "}
              {tab === "accounts"
                ? "Sign in to a provider below (or add a custom endpoint) to start using Graphview."
                : "Sign in to a provider on the Accounts tab, or add a custom endpoint."}
              {tab !== "accounts" && <> <button type="button" className="set-link" onClick={() => setTab("accounts")}>Go to Accounts</button></>}
            </div>
          )}
          {tab === "accounts" && <AccountsTab onChanged={changed} />}
          {tab === "models" && <ModelsTab settings={settings} models={models} onSettings={setSettings} onGoAccounts={() => setTab("accounts")} />}
          {tab === "endpoints" && <EndpointsTab endpoints={settings?.customEndpoints ?? []} loaded={settings !== null} onChanged={changed} />}
        </div>
      </div>
    </div>
  );
}

/* ===================== Accounts ===================== */

interface AccountDef { id: string; title: string; blurb: string; oauth: boolean; key: boolean }
const ACCOUNTS: AccountDef[] = [
  { id: "anthropic", title: "Anthropic", blurb: "Claude. Sign in with a Claude Pro/Max subscription, or use an API key.", oauth: true, key: true },
  { id: "openai-codex", title: "OpenAI subscription", blurb: "GPT models through your ChatGPT Plus/Pro plan. Sign in with ChatGPT.", oauth: true, key: false },
  { id: "openai", title: "OpenAI API key", blurb: "Pay-as-you-go OpenAI API access with a key from platform.openai.com.", oauth: false, key: true },
  { id: "opencode-go", title: "OpenCode Go", blurb: "Open coding models through your OpenCode Go subscription. Paste the API key from opencode.ai.", oauth: false, key: true },
  { id: "opencode", title: "OpenCode Zen", blurb: "Pay-as-you-go access to curated coding models through OpenCode Zen. Paste the API key from opencode.ai.", oauth: false, key: true },
];

function AccountsTab({ onChanged }: { onChanged: () => void }) {
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    try { setProviders(await getProviders()); setError(""); }
    catch (e) { setError(settingsErrText(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const done = useCallback(() => { void reload(); void refreshModels(); onChanged(); }, [reload, onChanged]);

  return (
    <section className="set-sec">
      <h3>Accounts</h3>
      <p className="set-help">Connect at least one provider. Credentials stay on this machine and are never shown again after you save them.</p>
      {error && <div className="errors">{error}</div>}
      {!providers && !error && <div className="set-note">Loading…</div>}
      {providers && ACCOUNTS.map((def) => (
        <AccountCard key={def.id} def={def} status={providers.find((p) => p.id === def.id)} onChanged={done} />
      ))}
    </section>
  );
}

function AccountCard({ def, status, onChanged }: { def: AccountDef; status: ProviderStatus | undefined; onChanged: () => void }) {
  const [login, setLogin] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const configured = !!status?.configured;
  const canSignOut = configured && (status?.authType === "oauth" || status?.source === "stored credential");
  const canOAuth = def.oauth && (status?.supportsOAuth ?? true);
  const canKey = def.key && (status?.supportsApiKey ?? true);

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!key.trim() || busy) return;
    setBusy(true); setError("");
    try { await putProviderKey(def.id, key.trim()); setKey(""); setKeyOpen(false); onChanged(); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(false); }
  };
  const signOut = async () => {
    setBusy(true); setError("");
    try { await deleteProviderCredential(def.id); onChanged(); }
    catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(false); }
  };

  return (
    <div className={`set-card${configured ? " ok" : ""}`}>
      <div className="set-card-head">
        <div className="set-card-title">{def.title}</div>
        {status
          ? <span className={`pill${configured ? " ok" : ""}`}>{configured ? `Configured${status.source ? ` · ${status.source}` : ""}` : "Not configured"}</span>
          : <span className="pill">Unknown</span>}
      </div>
      <div className="set-help">{def.blurb}</div>
      {!login && (
        <div className="set-actions">
          {canOAuth && (
            <button type="button" className={`sm${!configured ? " primary" : ""}`} disabled={busy}
              onClick={() => { setLogin(true); setKeyOpen(false); setError(""); }}>
              {configured && status?.authType === "oauth" ? "Sign in again" : "Sign in"}
            </button>
          )}
          {canKey && !keyOpen && (
            <button type="button" className={`sm${!configured && !canOAuth ? " primary" : ""}`} disabled={busy}
              onClick={() => { setKeyOpen(true); setError(""); }}>
              {configured && status?.authType === "api_key" ? "Replace API key" : "Set API key"}
            </button>
          )}
          {canSignOut && <button type="button" className="sm" disabled={busy} onClick={() => void signOut()}>Sign out</button>}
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
        <LoginFlow providerId={def.id} type="oauth"
          onClose={(ok) => { setLogin(false); if (ok) onChanged(); }} />
      )}
      {error && <div className="errors">{error}</div>}
    </div>
  );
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
              <div className="set-help">{ev.instructions ?? "Sign in in the browser tab that opens, then come back here."}</div>
              <div className="set-url" title={ev.url}>{ev.url}</div>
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
      {status === "error" && <div className="errors">{state?.error ?? "Sign-in failed."}</div>}
      {startError && <div className="errors">{startError}</div>}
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
        {error && <div className="errors">{error}</div>}
      </div>
    );
  }
  const secret = prompt.type === "secret";
  const manual = prompt.type === "manual_code";
  return (
    <form className="set-step" onSubmit={(e) => { e.preventDefault(); if (text.trim() || prompt.type === "text") void send(text.trim()); }}>
      <div className="set-prompt">{prompt.message}</div>
      {manual && !hasUrl && <div className="set-help">Waiting for the sign-in page link…</div>}
      <div className="set-inline">
        <input className="txt" type={secret ? "password" : "text"} autoFocus autoComplete="off" spellCheck={false} value={text}
          placeholder={prompt.placeholder ?? (manual ? "Paste the code" : "")} aria-label={prompt.message}
          onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="sm primary" disabled={busy || (prompt.type !== "text" && !text.trim())}>Submit</button>
      </div>
      {error && <div className="errors">{error}</div>}
    </form>
  );
}

/* ===================== Models ===================== */

interface RoleDef { role: ModelRole; label: string; help: string; autoLabel: string }
const ROLES: RoleDef[] = [
  { role: "architectModel", label: "Architect model", help: "Default model of new Architect chats, which design your graphs.", autoLabel: "Automatic" },
  { role: "defaultNodeModel", label: "Default agent model", help: "Default for graph nodes that don't pick their own model.", autoLabel: "Automatic" },
  { role: "titleModel", label: "Title model", help: "Names new graphs. A small, fast model is plenty.", autoLabel: "Same as default agent" },
];

function ModelsTab({ settings, models, onSettings, onGoAccounts }: {
  settings: SettingsView | null; models: ModelOption[]; onSettings: (s: SettingsView) => void; onGoAccounts: () => void;
}) {
  const [status, setStatus] = useState<Partial<Record<ModelRole, "saving" | "saved" | "failed">>>({});
  const [errors, setErrors] = useState<Partial<Record<ModelRole, string>>>({});
  const timers = useRef<Partial<Record<ModelRole, ReturnType<typeof setTimeout>>>>({});
  useEffect(() => () => { Object.values(timers.current).forEach((t) => t && clearTimeout(t)); }, []);

  const change = async (role: ModelRole, ref: string | null) => {
    clearTimeout(timers.current[role]);
    setStatus((s) => ({ ...s, [role]: "saving" }));
    setErrors((s) => ({ ...s, [role]: undefined }));
    try {
      onSettings(await putSettings({ [role]: ref }));
      setStatus((s) => ({ ...s, [role]: "saved" }));
      timers.current[role] = setTimeout(() => setStatus((s) => ({ ...s, [role]: undefined })), 2500);
    } catch (e) {
      setStatus((s) => ({ ...s, [role]: "failed" }));
      setErrors((s) => ({ ...s, [role]: settingsErrText(e) }));
    }
  };

  const nameOf = (ref: string | null | undefined) => (ref ? models.find((m) => m.ref === ref)?.name ?? ref : null);

  return (
    <section className="set-sec">
      <h3>Models</h3>
      <p className="set-help">Changes are saved immediately. Leave a role on automatic to let Graphview choose from what you have connected.</p>
      {!settings && <div className="set-note">Loading…</div>}
      {settings && models.length === 0 && (
        <div className="set-note">No models to choose from yet. <button type="button" className="set-link" onClick={onGoAccounts}>Sign in on the Accounts tab</button> first.</div>
      )}
      {settings && ROLES.map((r) => {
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
      })}
    </section>
  );
}

/* ===================== Endpoints ===================== */

const API_LABEL: Record<EndpointApi, string> = {
  "openai-completions": "OpenAI-compatible (chat completions)",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

function EndpointsTab({ endpoints, loaded, onChanged }: { endpoints: CustomEndpoint[]; loaded: boolean; onChanged: () => void }) {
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
      <h3>Custom endpoints</h3>
      <p className="set-help">
        Connect any server that speaks a supported chat API, such as LM Studio, Ollama or any OpenAI-compatible URL
        like <code>http://localhost:1234/v1</code>. For OpenCode Go or Zen, use the Accounts tab instead.
      </p>
      {error && <div className="errors">{error}</div>}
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
        <button type="button" className="sm primary" onClick={() => setEditing("new")}>+ Add endpoint</button>
      </div>
    </section>
  );
}

function EndpointForm({ initial, onChanged, onClose }: { initial: CustomEndpoint | null; onChanged: () => void; onClose: () => void }) {
  const [id, setId] = useState<string | null>(initial?.id ?? null); // set once the endpoint exists on the server
  const [name, setName] = useState(initial?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [api, setApi] = useState<EndpointApi>(initial?.api ?? "openai-completions");
  const [keyless, setKeyless] = useState(initial?.keyless ?? false);
  const [models, setModels] = useState<EndpointModel[]>(initial?.models.length ? initial.models.map((m) => ({ ...m })) : [{ id: "" }]);
  const [hasKey, setHasKey] = useState(initial?.hasKey ?? false);
  const [keyMode, setKeyMode] = useState<"keep" | "set" | "remove">(initial?.hasKey ? "keep" : "set");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"" | "save" | "test" | "fetch">("");
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  const cleanModels = () =>
    models.map((m) => ({ ...m, id: m.id.trim(), name: m.name?.trim() || undefined })).filter((m) => m.id);

  /** Create or update; returns the endpoint id. */
  const persist = async (): Promise<string> => {
    const body = { name: name.trim(), baseUrl: baseUrl.trim(), api, keyless, models: cleanModels() };
    let ep: CustomEndpoint;
    if (id) {
      ep = await updateEndpoint(id, { ...body, ...(keyMode === "set" && key.trim() ? { apiKey: key.trim() } : keyMode === "remove" ? { apiKey: null } : {}) });
    } else {
      ep = await createEndpoint({ ...body, ...(keyMode === "set" && key.trim() ? { apiKey: key.trim() } : {}) });
    }
    setId(ep.id); setHasKey(ep.hasKey);
    setKey(""); setKeyMode(ep.hasKey ? "keep" : "set");
    onChanged();
    return ep.id;
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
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
      const r = await probeEndpoint({
        baseUrl: baseUrl.trim(), api,
        ...(keyMode === "set" && key.trim() ? { apiKey: key.trim() } : {}),
        ...(id && (keyMode === "keep" || (keyMode === "set" && !key.trim())) ? { endpointId: id } : {}),
      });
      const have = new Set(models.map((m) => m.id.trim()));
      const added = r.models.filter((m) => !have.has(m));
      setModels((cur) => [...cur.filter((m) => m.id.trim()), ...added.map((m) => ({ id: m }))]);
      setInfo(r.models.length ? `Found ${r.models.length} model${r.models.length === 1 ? "" : "s"}${added.length ? `, added ${added.length}` : ", all already listed"}.` : "The server listed no models. Add them by hand.");
    } catch (er) { setError(settingsErrText(er)); }
    finally { setBusy(""); }
  };

  const setModel = (i: number, patch: Partial<EndpointModel>) =>
    setModels((cur) => cur.map((m, j) => (j === i ? { ...m, ...patch } : m)));
  const canSave = name.trim() && baseUrl.trim() && models.some((m) => m.id.trim());

  return (
    <form className="set-sec set-form" onSubmit={(e) => void save(e)}>
      <h3>{initial ? `Edit ${initial.name}` : "Add endpoint"}</h3>
      <p className="set-help">
        Examples: LM Studio (<code>http://localhost:1234/v1</code>), Ollama (<code>http://localhost:11434/v1</code>),
        or any OpenAI-compatible URL. OpenCode Go and Zen are built in; go to the Accounts tab for them.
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
            <input className="txt" type="password" autoComplete="off" spellCheck={false} value={key} placeholder="Write-only, never shown again"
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
              <input className="txt" value={m.id} spellCheck={false} placeholder="model id" aria-label="Model id" onChange={(e) => setModel(i, { id: e.target.value })} />
              <input className="txt" value={m.name ?? ""} placeholder="display name (optional)" aria-label="Display name" onChange={(e) => setModel(i, { name: e.target.value })} />
              <label className="set-img" title="Enable if the model can read screenshots">
                <input type="checkbox" checked={!!m.images} onChange={(e) => setModel(i, { images: e.target.checked })} />
                images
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
        <div className="set-help">Images: enable if the model can read screenshots.</div>
        {info && <div className="set-help">{info}</div>}
      </div>

      {error && <div className="errors">{error}</div>}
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
