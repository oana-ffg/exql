import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRight, Database, Folder, Plus, ShieldCheck } from "lucide-react";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { Modal } from "./Modal";
import { request } from "./api";
import type { Connection, ConnectionProfile } from "./types";
import {
  connectionColors,
  connectionColorStyle,
  nextConnectionColor,
} from "./connectionColors";
import { moveById, useDragReorder, type DropSide } from "./reorder";

const defaults: Connection = {
  server: "localhost",
  database: "master",
  authentication: "windows",
  username: "",
  password: "",
  encrypt: true,
  trustServerCertificate: false,
};
// Where a profile connects. A connection string profile keeps only these values from its string.
const sameDestination = (
  a: ConnectionProfile["connection"],
  b: ConnectionProfile["connection"],
) =>
  a.server === b.server &&
  a.database === b.database &&
  a.authentication === b.authentication &&
  (a.username ?? "") === (b.username ?? "");

export function ConnectionDialog({
  busy,
  onConnect,
  onClose,
  usedColors,
  onProfileSaved,
}: {
  busy: boolean;
  onConnect: (connection: Connection | string, color?: string) => Promise<void>;
  onClose: () => void;
  usedColors: (string | undefined)[];
  onProfileSaved: (profile: ConnectionProfile, moved: boolean) => void;
}) {
  const [form, setForm] = useState<Connection>(defaults);
  const [profiles, setProfiles] = useState<ConnectionProfile[]>([]);
  const [id, setId] = useState<string | null>(null);
  const [cloneSource, setCloneSource] = useState<ConnectionProfile | null>(
    null,
  );
  const context = useContextMenu<ConnectionProfile>();
  const orderWrites = useRef(Promise.resolve());
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [color, setColor] = useState<string | null>(null);
  const [remember, setRemember] = useState(true);
  const [keepPassword, setKeepPassword] = useState(false);
  const [showString, setShowString] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const disabled = busy || pending;
  const stringMode = form.authentication === "connectionString";
  const selectedColor =
    color ??
    nextConnectionColor([
      ...usedColors,
      ...profiles.map((profile) => profile.color),
    ]);
  useEffect(() => {
    const abort = new AbortController();
    request<ConnectionProfile[]>("/profiles", undefined, abort.signal)
      .then(setProfiles)
      .catch((error) => {
        if (!abort.signal.aborted) setError(error.message);
      });
    return () => abort.abort();
  }, []);
  function set<K extends keyof Connection>(key: K, value: Connection[K]) {
    setForm({ ...form, [key]: value });
  }
  function newConnection() {
    setId(null);
    setCloneSource(null);
    setForm(defaults);
    setName("");
    setFolder("");
    setColor(null);
    setKeepPassword(false);
    setShowString(false);
    setRemember(true);
    setError("");
  }
  function selectProfile(profile: ConnectionProfile, clone = false) {
    setId(clone ? null : profile.id);
    setCloneSource(clone ? profile : null);
    setForm({
      ...profile.connection,
      username: profile.connection.username ?? "",
      password: "",
      connectionString: "",
    });
    setName(clone ? profile.name + " (copy)" : profile.name);
    setFolder(profile.folder);
    setColor(clone ? null : (profile.color ?? null));
    setKeepPassword(
      profile.connection.authentication === "sql" ||
        profile.connection.authentication === "connectionString",
    );
    setShowString(false);
    setRemember(true);
    setError("");
  }
  async function deleteProfile(profile: ConnectionProfile) {
    if (
      !window.confirm("Delete " + profile.name + " and its saved credential?")
    )
      return;
    setPending(true);
    setError("");
    try {
      await request("/profiles/" + profile.id, undefined, undefined, "DELETE");
      setProfiles((current) =>
        current.filter((item) => item.id !== profile.id),
      );
      if (id === profile.id || cloneSource?.id === profile.id) newConnection();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setPending(false);
    }
  }
  function moveProfile(profileId: string, targetId: string, side: DropSide) {
    const next = moveById(profiles, profileId, targetId, side);
    const ids = next.map((item) => item.id);
    setProfiles(next);
    setError("");
    // One at a time, because a held Shift+arrow must not save out of order.
    orderWrites.current = orderWrites.current
      .then(() => request<void>("/profiles/order", { ids }))
      .catch(async (error: Error) => {
        setError(`Could not save the new order: ${error.message}`);
        setProfiles(await request<ConnectionProfile[]>("/profiles"));
      })
      .catch((error: Error) => {
        setError(
          `Could not save the new order, and could not reload the list: ${error.message}`,
        );
      });
  }
  const profileDrag = useDragReorder({
    axis: "y",
    canDrop: (profileId, targetId) =>
      profiles.find((item) => item.id === profileId)?.folder ===
      profiles.find((item) => item.id === targetId)?.folder,
    onMove: moveProfile,
  });
  function moveProfileByKey(
    profile: ConnectionProfile,
    event: KeyboardEvent<HTMLElement>,
  ) {
    if (
      !event.shiftKey ||
      disabled ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")
    )
      return;
    event.preventDefault();
    const siblings = profiles.filter((item) => item.folder === profile.folder);
    const up = event.key === "ArrowUp";
    const target = siblings[siblings.indexOf(profile) + (up ? -1 : 1)];
    if (target) moveProfile(profile.id, target.id, up ? "before" : "after");
  }
  async function connectSaved(profile: ConnectionProfile) {
    setError("");
    try {
      await onConnect(profile.id, profile.color);
    } catch (error) {
      setError((error as Error).message);
    }
  }
  async function save() {
    const profile = await request<ConnectionProfile>("/profiles", {
      id,
      name,
      folder,
      connection: form,
      keepPassword,
      credentialSourceId: cloneSource?.id,
      color: selectedColor,
    });
    const previous = profiles.find((item) => item.id === profile.id);
    // A newly entered connection string can change any keyword, such as ApplicationIntent, and
    // the saved string never returns to the page, so it counts as a new destination.
    const moved =
      !!previous &&
      ((stringMode && !keepPassword) ||
        !sameDestination(previous.connection, profile.connection));
    setProfiles((current) =>
      current.some((item) => item.id === profile.id)
        ? current.map((item) => (item.id === profile.id ? profile : item))
        : [...current, profile],
    );
    setId(profile.id);
    setCloneSource(null);
    setColor(profile.color);
    onProfileSaved(profile, moved);
    setKeepPassword(form.authentication === "sql" || stringMode);
    setForm({ ...profile.connection, password: "", connectionString: "" });
    return profile.id;
  }
  return (
    <Modal
      title="Database connections"
      className="connection-dialog"
      onClose={() => {
        if (!disabled) onClose();
      }}
    >
      <div className="connection-dialog-body">
        <aside className="saved-connections" aria-label="Saved connections">
          <button
            type="button"
            className="new-connection-button"
            disabled={disabled}
            onClick={newConnection}
          >
            <Plus size={14} />
            New connection
          </button>
          <div className="saved-connections-list">
            {profiles.length === 0 && (
              <p className="hint">No saved connections yet.</p>
            )}
            {[...new Set(profiles.map((profile) => profile.folder))]
              .sort()
              .map((group) => (
                <div key={group}>
                  <div className="connection-group">
                    <Folder size={12} />
                    {group || "Connections"}
                  </div>
                  {profiles
                    .filter((profile) => profile.folder === group)
                    .map((profile) => {
                      const menu = context.bind(profile);
                      return (
                        <div
                          className={`profile-row ${id === profile.id ? "active" : ""}`}
                          style={connectionColorStyle(profile.color)}
                          key={profile.id}
                          tabIndex={0}
                          {...profileDrag.bind(profile.id, !disabled)}
                          onContextMenu={menu.onContextMenu}
                          onKeyDown={(event) => {
                            moveProfileByKey(profile, event);
                            menu.onKeyDown(event);
                          }}
                        >
                          <button
                            type="button"
                            disabled={disabled}
                            aria-label={`Connect to ${profile.name}`}
                            title={`Connect to ${profile.name}. Right-click for more.`}
                            className="profile-select"
                            onClick={() => void connectSaved(profile)}
                          >
                            <Database size={14} />
                            <span>
                              <strong>{profile.name}</strong>
                              <small>
                                {profile.connection.server} /{" "}
                                {profile.connection.database}
                              </small>
                            </span>
                          </button>
                        </div>
                      );
                    })}
                </div>
              ))}
          </div>
        </aside>
        {context.menu && (
          <ContextMenu
            position={context.menu}
            label={context.menu.target.name}
            onClose={context.close}
            actions={[
              {
                label: "Connect",
                disabled,
                run: () => void connectSaved(context.menu!.target),
              },
              {
                label: "Edit",
                disabled,
                run: () => selectProfile(context.menu!.target),
              },
              {
                label: "Clone…",
                disabled,
                run: () => selectProfile(context.menu!.target, true),
              },
              {
                label: "Delete…",
                separator: true,
                disabled,
                run: () => void deleteProfile(context.menu!.target),
              },
            ]}
          />
        )}
        <form
          className="connection-editor"
          onSubmit={async (event) => {
            event.preventDefault();
            setError("");
            setPending(true);
            try {
              await onConnect(remember ? await save() : form, selectedColor);
            } catch (error) {
              setError((error as Error).message);
            } finally {
              setPending(false);
            }
          }}
        >
          <div className="connection-editor-fields">
            <div className="connection-type">
              <Database size={24} />
              <div>
                <strong>
                  {cloneSource
                    ? `Clone of ${cloneSource.name}`
                    : id
                      ? name
                      : "New SQL Server connection"}
                </strong>
                <span>SQL Server & Azure SQL Database</span>
              </div>
            </div>
            <fieldset disabled={disabled}>
              <div className="connection-color-picker">
                <div role="radiogroup" aria-label="Connection color">
                  <span>Connection color</span>
                  <div className="connection-color-options">
                    {connectionColors.map((option) => (
                      <input
                        type="radio"
                        name="connection-color"
                        key={option.value}
                        aria-label={option.name}
                        title={option.name}
                        value={option.value}
                        checked={selectedColor === option.value}
                        onChange={() => setColor(option.value)}
                        style={connectionColorStyle(option.value)}
                      />
                    ))}
                    <input
                      type="color"
                      aria-label="Custom connection color"
                      title="Custom connection color"
                      value={selectedColor}
                      onChange={(event) => setColor(event.target.value)}
                    />
                  </div>
                </div>
              </div>
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => {
                    setRemember(e.target.checked);
                    if (!e.target.checked) setKeepPassword(false);
                  }}
                />
                Save this connection
              </label>
              {remember && (
                <div className="form-columns">
                  <label>
                    Connection name
                    <input
                      required
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                  <label>
                    Folder (optional)
                    <input
                      value={folder}
                      onChange={(e) => setFolder(e.target.value)}
                    />
                  </label>
                </div>
              )}
              <label>
                Connection method
                <select
                  aria-label="Connection method"
                  value={stringMode ? "connectionString" : "fields"}
                  onChange={(event) => {
                    setForm({
                      ...form,
                      authentication:
                        event.target.value === "connectionString"
                          ? "connectionString"
                          : "windows",
                      connectionString: "",
                      password: "",
                    });
                    setKeepPassword(false);
                    setShowString(false);
                  }}
                >
                  <option value="fields">Connection details</option>
                  <option value="connectionString">Connection string</option>
                </select>
              </label>
              {stringMode ? (
                <>
                  {(id || cloneSource) && remember && (
                    <label className="check-label">
                      <input
                        type="checkbox"
                        checked={keepPassword}
                        onChange={(event) =>
                          setKeepPassword(event.target.checked)
                        }
                      />
                      {cloneSource
                        ? `Keep the connection string from ${cloneSource.name}`
                        : "Keep the saved connection string"}
                    </label>
                  )}
                  {!keepPassword && (
                    <>
                      <label>
                        Connection string
                        <input
                          type={showString ? "text" : "password"}
                          required
                          autoComplete="off"
                          spellCheck={false}
                          value={form.connectionString ?? ""}
                          onChange={(event) =>
                            set("connectionString", event.target.value)
                          }
                        />
                      </label>
                      <label className="check-label">
                        <input
                          type="checkbox"
                          checked={showString}
                          onChange={(event) =>
                            setShowString(event.target.checked)
                          }
                        />
                        Show connection string
                      </label>
                    </>
                  )}
                  <p className="hint">
                    Paste a SQL Server / Azure SQL connection string with a
                    server and database. Its authentication, encryption, and
                    advanced options are used directly.
                  </p>
                </>
              ) : (
                <>
                  <div className="form-columns">
                    <label>
                      Server
                      <input
                        required
                        value={form.server}
                        onChange={(e) => set("server", e.target.value)}
                      />
                    </label>
                    <label>
                      Database
                      <input
                        required
                        value={form.database}
                        onChange={(e) => set("database", e.target.value)}
                      />
                    </label>
                  </div>
                  <label>
                    Authentication
                    <select
                      value={form.authentication}
                      onChange={(e) => {
                        set(
                          "authentication",
                          e.target.value as Connection["authentication"],
                        );
                        setKeepPassword(false);
                      }}
                    >
                      <option value="windows">Windows integrated</option>
                      <option value="sql">SQL Server login</option>
                      <option value="entra">Microsoft Entra interactive</option>
                    </select>
                  </label>
                  {form.authentication !== "windows" && (
                    <label>
                      {form.authentication === "entra"
                        ? "Email (optional)"
                        : "Username"}
                      <input
                        autoComplete="off"
                        required={form.authentication === "sql"}
                        value={form.username}
                        onChange={(e) => set("username", e.target.value)}
                      />
                    </label>
                  )}
                  {form.authentication === "sql" && (
                    <>
                      {(id || cloneSource) && remember && (
                        <label className="check-label">
                          <input
                            type="checkbox"
                            checked={keepPassword}
                            onChange={(e) => setKeepPassword(e.target.checked)}
                          />
                          {cloneSource
                            ? `Keep the password from ${cloneSource.name}`
                            : "Keep the saved password"}
                        </label>
                      )}
                      {!keepPassword && (
                        <label>
                          Password
                          <input
                            type="password"
                            autoComplete="off"
                            value={form.password}
                            onChange={(e) => set("password", e.target.value)}
                          />
                        </label>
                      )}
                    </>
                  )}
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={form.encrypt}
                      onChange={(e) => set("encrypt", e.target.checked)}
                    />
                    Encrypt connection
                  </label>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={form.trustServerCertificate}
                      onChange={(e) =>
                        set("trustServerCertificate", e.target.checked)
                      }
                    />
                    Trust server certificate (local development)
                  </label>
                </>
              )}
            </fieldset>
            <p className="hint">
              <ShieldCheck size={14} />
              Saved passwords and full connection strings are encrypted in
              Windows Credential Manager for your Windows account. They are
              never returned to the interface.
            </p>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
          </div>
          <footer className="modal-footer">
            <button type="button" onClick={onClose} disabled={disabled}>
              Cancel
            </button>
            {remember && (
              <button
                type="button"
                disabled={disabled || !name.trim()}
                onClick={async () => {
                  setPending(true);
                  setError("");
                  try {
                    await save();
                  } catch (error) {
                    setError((error as Error).message);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                Save only
              </button>
            )}
            <button className="primary" disabled={disabled}>
              {disabled
                ? "Connecting…"
                : remember
                  ? "Save & connect"
                  : "Connect"}
              <ArrowRight size={15} />
            </button>
          </footer>
        </form>
      </div>
    </Modal>
  );
}
