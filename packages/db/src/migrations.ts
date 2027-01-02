/** Ordered schema migrations, tracked through `PRAGMA user_version`. Never edit a released step; append a new one. */
export const MIGRATIONS: readonly string[] = [
  /* 1 */ `
  CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
  );
  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT,
    secret_ref TEXT,
    options TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
  );
  CREATE TABLE model_roles (
    role TEXT PRIMARY KEY,
    config TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
  );
  CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    role TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    ref TEXT,
    ok INTEGER NOT NULL DEFAULT 1,
    error TEXT
  );
  CREATE INDEX usage_ledger_at ON usage_ledger(at);
  CREATE INDEX usage_ledger_role_at ON usage_ledger(role, at);
  CREATE TABLE effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
  );
  CREATE UNIQUE INDEX effects_kind_key ON effects(kind, key);
  CREATE INDEX effects_due ON effects(kind, due_at);
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL DEFAULT (unixepoch('subsec') * 1000)
  );
  CREATE INDEX messages_conversation ON messages(conversation_id, created_at);
  `,
  /* 2: M1 domain (threads, triggers, tickets, subscriptions, assignments, reports) and agent runtime (sessions, inbox, jobs, blobs) */ `
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    ref TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE triggers (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    source TEXT NOT NULL,
    actor TEXT NOT NULL,
    human INTEGER NOT NULL,
    text TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    disposition TEXT NOT NULL DEFAULT '{}',
    at INTEGER NOT NULL
  );
  CREATE INDEX triggers_thread ON triggers(thread_id, at);
  CREATE TABLE tickets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    note TEXT,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    origin TEXT NOT NULL,
    mandate TEXT NOT NULL,
    directory TEXT NOT NULL,
    session_id TEXT NOT NULL,
    latest_report TEXT,
    attention TEXT,
    ended TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX tickets_thread ON tickets(thread_id);
  CREATE TABLE subscriptions (
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    kind TEXT NOT NULL DEFAULT 'own',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, thread_id)
  );
  CREATE INDEX subscriptions_thread ON subscriptions(thread_id);
  CREATE TABLE assignments (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    reason TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    end_reason TEXT
  );
  CREATE INDEX assignments_ticket ON assignments(ticket_id, started_at);
  CREATE TABLE reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    assignment_id TEXT,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    human_action TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX reports_ticket ON reports(ticket_id, at);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    model_role TEXT NOT NULL,
    ticket_id TEXT,
    state TEXT NOT NULL DEFAULT 'idle',
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE session_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX session_events_session ON session_events(session_id, id);
  CREATE TABLE session_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    human INTEGER NOT NULL DEFAULT 0,
    wake INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    taken_at INTEGER
  );
  CREATE INDEX session_inbox_pending ON session_inbox(session_id, taken_at);
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    status TEXT NOT NULL,
    background INTEGER NOT NULL DEFAULT 0,
    exit_code INTEGER,
    output TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE INDEX jobs_session ON jobs(session_id, started_at);
  CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  ALTER TABLE messages ADD COLUMN ticket_id TEXT;
  ALTER TABLE messages ADD COLUMN trigger_id TEXT;
  `,
  /* 3: M2 external sources (mirror conversations for external threads, unread state) and routines */ `
  ALTER TABLE conversations ADD COLUMN source TEXT NOT NULL DEFAULT 'webchat';
  ALTER TABLE conversations ADD COLUMN thread_id TEXT;
  ALTER TABLE conversations ADD COLUMN origin TEXT NOT NULL DEFAULT 'owner';
  ALTER TABLE conversations ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE conversations ADD COLUMN last_read_at INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX conversations_thread ON conversations(thread_id) WHERE thread_id IS NOT NULL;
  ALTER TABLE subscriptions ADD COLUMN closed TEXT;
  CREATE TABLE routines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    schedule TEXT NOT NULL,
    prompt TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    conversation_id TEXT,
    last_fired_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  /* 4: M3 review (approvals waiting for the owner, audit log) */ `
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    input TEXT NOT NULL,
    risk TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by TEXT,
    note TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX approvals_pending ON approvals(status, created_at);
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    ticket_id TEXT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    tool TEXT,
    input TEXT,
    risk TEXT,
    decision TEXT NOT NULL,
    reason TEXT
  );
  CREATE INDEX audit_log_at ON audit_log(at);
  `,
  /* 5: M5 deliverables a task produced (shown as attachments and in the library) */ `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX artifacts_path ON artifacts(ticket_id, path);
  `,
  /* 6: M6 memory runtime (entries with provenance, trust, confidence, TTL) and task-scoped grants */ `
  CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    scope TEXT,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    trust TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 1,
    source_refs TEXT NOT NULL DEFAULT '[]',
    supersedes TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    valid_from INTEGER NOT NULL,
    expires_at INTEGER,
    superseded_by TEXT,
    embedding TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX memories_status ON memories(status, kind, scope);
  CREATE TABLE grants (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE UNIQUE INDEX grants_key ON grants(ticket_id, tool, key);
  `,
  /* 7: v6 goals (long-running aims with progress) and what the assistant did toward them */ `
  CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'target',
    style TEXT NOT NULL DEFAULT 'amount',
    unit TEXT NOT NULL DEFAULT '',
    current REAL NOT NULL DEFAULT 0,
    target REAL NOT NULL,
    note TEXT,
    headline TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE goal_log (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    text TEXT NOT NULL,
    delta REAL
  );
  CREATE INDEX goal_log_at ON goal_log(goal_id, at);
  `,
  /* 8: v6 动态, what the assistant noticed changing in what it watches for the owner */ `
  CREATE TABLE feed (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    icon TEXT NOT NULL DEFAULT 'bell',
    card TEXT,
    action TEXT,
    conversation_id TEXT,
    ticket_id TEXT,
    seen INTEGER NOT NULL DEFAULT 0,
    dismissed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX feed_at ON feed(at);
  `,
  /* 9: v7 standing grants, kinds of action the owner said to just do from now on (「以后这类直接做」) */ `
  CREATE TABLE standing_grants (
    id TEXT PRIMARY KEY,
    tool TEXT NOT NULL,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE UNIQUE INDEX standing_grants_key ON standing_grants(tool, key);
  `,
  /* 10: files the owner attached to messages (+ 添加文件, dropped into the chat or onto desktop 糯糯) */ `
  CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    message_id TEXT,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX uploads_conversation ON uploads(conversation_id, created_at);
  `,
  /* 11: 动态 👍/👎/收藏, and 目标 sub-goals in the owner's order */ `
  ALTER TABLE feed ADD COLUMN reaction TEXT;
  ALTER TABLE feed ADD COLUMN saved INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE goals ADD COLUMN parent_id TEXT;
  ALTER TABLE goals ADD COLUMN position REAL;
  `,
  /* 12: a job's process id, so a restart can stop commands the previous process left behind */ `
  ALTER TABLE jobs ADD COLUMN pid INTEGER;
  `,
  /* 13: unified v1 authentication (devices, rotating refresh sessions, WebAuthn passkeys, auth audit) */ `
  CREATE TABLE auth_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    platform TEXT,
    display TEXT NOT NULL DEFAULT 'full',
    scopes TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES auth_devices(id) ON DELETE CASCADE,
    refresh_hash TEXT NOT NULL,
    retired_hashes TEXT NOT NULL DEFAULT '[]',
    access_version INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    revoke_reason TEXT,
    ip TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX auth_sessions_device ON auth_sessions(device_id, revoked_at);
  CREATE INDEX auth_sessions_family ON auth_sessions(family_id);
  CREATE INDEX auth_sessions_refresh ON auth_sessions(refresh_hash);
  CREATE TABLE auth_passkeys (
    id TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    device_type TEXT,
    backed_up INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE auth_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    device_id TEXT,
    session_id TEXT,
    ip TEXT,
    detail TEXT
  );
  CREATE INDEX auth_audit_at ON auth_audit(at);
  `,
  /* 14: hot-path indexes: pending approvals per ticket, usage by ref, uploads per message */ `
  CREATE INDEX IF NOT EXISTS approvals_ticket_status ON approvals(ticket_id, status);
  CREATE INDEX IF NOT EXISTS usage_ledger_ref ON usage_ledger(ref);
  CREATE INDEX IF NOT EXISTS uploads_message ON uploads(message_id);
  `,
  /* 15: memory auto-verification pending reason and independent batch evidence */ `
  ALTER TABLE memories ADD COLUMN pending_reason TEXT;
  ALTER TABLE memories ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]';
  UPDATE memories SET pending_reason = 'unknown' WHERE status = 'pending' AND pending_reason IS NULL;
  `,
  /* 16: Gmail follow-up agreements (owner-requested due checks with versioned delivery) */ `
  CREATE TABLE followups (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    origin_trigger_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'gmail',
    account_email TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    anchor_message_id TEXT NOT NULL,
    anchor_sent_at INTEGER NOT NULL,
    target_email TEXT NOT NULL,
    target_label TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    thread_url TEXT,
    due_at INTEGER NOT NULL,
    timezone TEXT NOT NULL,
    quiet_anomaly INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'waiting',
    outcome_reason TEXT,
    detail TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_at INTEGER,
    last_verified_at INTEGER,
    result_message_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX followups_origin_trigger ON followups(origin_trigger_id);
  CREATE UNIQUE INDEX followups_idempotency ON followups(idempotency_key);
  CREATE INDEX followups_ticket ON followups(ticket_id);
  CREATE UNIQUE INDEX followups_ticket_active ON followups(ticket_id)
    WHERE status IN ('waiting','checking','needs_decision','unverifiable','draft_delivered');
  CREATE UNIQUE INDEX followups_target_active ON followups(account_email, anchor_message_id, target_email)
    WHERE status IN ('waiting','checking','needs_decision','unverifiable','draft_delivered');
  CREATE INDEX followups_thread ON followups(account_email, thread_id);
  CREATE INDEX followups_status_due ON followups(status, due_at);
  `,
  /* 17: follow-up resend anchors + active-only idempotency (terminal rows no longer block a new delegation) */ `
  ALTER TABLE followups ADD COLUMN resent_anchor_message_id TEXT;
  ALTER TABLE followups ADD COLUMN resent_anchor_sent_at INTEGER;
  DROP INDEX IF EXISTS followups_origin_trigger;
  DROP INDEX IF EXISTS followups_idempotency;
  CREATE UNIQUE INDEX followups_origin_trigger ON followups(origin_trigger_id)
    WHERE status IN ('waiting','checking','needs_decision','unverifiable','draft_delivered');
  CREATE UNIQUE INDEX followups_idempotency ON followups(idempotency_key)
    WHERE status IN ('waiting','checking','needs_decision','unverifiable','draft_delivered');
  CREATE INDEX followups_origin_trigger_query ON followups(origin_trigger_id);
  CREATE INDEX followups_idempotency_query ON followups(idempotency_key);
  `,
  /* 18: P2 matter digest references (AC-09) + persisted mute/pause scopes (AC-10) */ `
  ALTER TABLE feed ADD COLUMN matter_key TEXT;
  ALTER TABLE feed ADD COLUMN source TEXT NOT NULL DEFAULT '';
  ALTER TABLE feed ADD COLUMN scope TEXT NOT NULL DEFAULT '';
  ALTER TABLE feed ADD COLUMN checked_at INTEGER;
  ALTER TABLE feed ADD COLUMN event_at INTEGER;
  ALTER TABLE feed ADD COLUMN event_seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE feed ADD COLUMN qualify INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE feed ADD COLUMN valid_until INTEGER;
  CREATE TABLE matters (
    id TEXT PRIMARY KEY,
    matter_key TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL DEFAULT '',
    feed_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    card TEXT,
    kind TEXT NOT NULL DEFAULT 'feed',
    checked_at INTEGER NOT NULL,
    event_at INTEGER NOT NULL,
    event_seq INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'valid',
    qualifies INTEGER NOT NULL DEFAULT 1,
    valid_until INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    notified_version INTEGER NOT NULL DEFAULT 0,
    delivered_at INTEGER,
    delivered_channel TEXT,
    read_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX matters_identity ON matters(matter_key, source, scope);
  CREATE INDEX matters_pending ON matters(status, notified_version);
  CREATE TABLE background_pauses (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    reason TEXT,
    paused_at INTEGER NOT NULL,
    paused_by TEXT NOT NULL DEFAULT 'owner',
    resumed_at INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX background_pauses_active ON background_pauses(scope_key) WHERE active = 1;
  CREATE INDEX background_pauses_kind ON background_pauses(active, kind);
  `,
  /* 19: AC-11a vacation follow-up recommendation (deterministic, null unless an explicit return date was parsed) */ `
  ALTER TABLE followups ADD COLUMN recommended_due_at INTEGER;
  ALTER TABLE followups ADD COLUMN recommended_reason TEXT;
  `,
  /* 20: account & credential management (encrypted vault metadata, credential input requests; secrets stay in SecretStore) */ `
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    service TEXT NOT NULL,
    kind TEXT NOT NULL,
    account TEXT,
    hosts TEXT NOT NULL DEFAULT '[]',
    auth_config TEXT NOT NULL DEFAULT '{}',
    policy TEXT NOT NULL DEFAULT 'ask',
    secret_ref TEXT NOT NULL,
    secret_hint TEXT NOT NULL DEFAULT '••••••',
    last_used_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX credentials_service ON credentials(service);
  CREATE INDEX credentials_updated ON credentials(updated_at);
  CREATE TABLE credential_requests (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
    session_id TEXT,
    title TEXT NOT NULL,
    reason TEXT NOT NULL,
    target TEXT NOT NULL,
    account_preset TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    grant_scope TEXT,
    credential_id TEXT,
    resolved_summary TEXT,
    decided_by TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  );
  CREATE INDEX credential_requests_ticket ON credential_requests(ticket_id, status);
  CREATE INDEX credential_requests_conv ON credential_requests(conversation_id, created_at);
  `,
  /* 21: Huawei Push device registrations (HMAC digest + AES-256-GCM ciphertext only) and sanitized delivery receipts */ `
  CREATE TABLE push_registrations (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'huawei',
    platform TEXT NOT NULL,
    bundle_name TEXT NOT NULL,
    environment TEXT NOT NULL,
    token_digest TEXT NOT NULL,
    token_ciphertext TEXT NOT NULL,
    token_nonce TEXT NOT NULL,
    token_tag TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE UNIQUE INDEX push_registrations_active_digest ON push_registrations(token_digest) WHERE revoked_at IS NULL;
  CREATE UNIQUE INDEX push_registrations_active_device ON push_registrations(device_id, provider) WHERE revoked_at IS NULL;
  CREATE INDEX push_registrations_device ON push_registrations(device_id, provider);
  CREATE TABLE push_deliveries (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL,
    device_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'huawei',
    status TEXT NOT NULL DEFAULT 'pending',
    code TEXT,
    request_id TEXT,
    reason_key TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    test_message INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX push_deliveries_idempotency ON push_deliveries(idempotency_key);
  CREATE INDEX push_deliveries_request ON push_deliveries(request_id);
  CREATE INDEX push_deliveries_device_created ON push_deliveries(device_id, created_at);
  `,
]
