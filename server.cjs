#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SERVER_NAME = 'agent-bridge';
const SERVER_VERSION = '3.0.0';
const DEFAULT_ROOM = 'default';
const DEFAULT_WAIT_SEC = 45;
const MAX_WAIT_SEC = 120;
const POLL_INTERVAL_MS = 180;
const HEARTBEAT_UPDATE_MS = 4000;
const LOCK_STALE_MS = 3000;
const DEFAULT_STATUS_TAIL = 3;
const MAX_STATUS_TAIL = 50;
const STATUS_PREVIEW_CHARS = 1200;

// peer_export may write here as well as in the caller's project.
const EXPORT_ROOT = 'C:\\Antigravity';

// The self-test always gets its own scratch directory, so it can never touch real rooms.
const DATA_DIR =
  require.main === module && process.argv.includes('--selftest')
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-selftest-'))
    : process.env.AGENT_BRIDGE_DATA_DIR
      ? path.resolve(process.env.AGENT_BRIDGE_DATA_DIR)
      : path.join(__dirname, 'data');
const ARCHIVE_DIR = path.join(DATA_DIR, 'archive');

let dirsEnsured = false;
function ensureDirs() {
  if (!dirsEnsured) {
    fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    dirsEnsured = true;
  }
}

function sanitizeRoomName(room) {
  const cleaned = String(room || DEFAULT_ROOM)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return cleaned || DEFAULT_ROOM;
}

function findGitRoot(inputPath) {
  let current = path.resolve(inputPath);
  try {
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      current = path.dirname(current);
    }
  } catch {}
  let dir = current;
  while (true) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) {
        return dir;
      }
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return current;
}

function normalizeProjectPath(projectPath) {
  const raw = String(projectPath || '').trim();
  if (!raw) return null;
  let resolved = findGitRoot(raw);
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith('/') || resolved.endsWith('\\'))) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

// A linked git worktree has a .git *file* pointing at <main>/.git/worktrees/<name>. Returns <main> for one, so every
// worktree of a repo shares its room, and the path itself for anything else: a normal checkout (.git is a folder), a
// submodule (it points into .git/modules) or a worktree of a repo whose git folder isn't named .git.
function mainCheckoutOf(checkoutRoot) {
  let pointer;
  try {
    pointer = fs.readFileSync(path.join(checkoutRoot, '.git'), 'utf-8');
  } catch {
    return checkoutRoot;
  }
  if (!pointer.startsWith('gitdir:')) return checkoutRoot;
  const worktreesDir = path.dirname(path.resolve(checkoutRoot, pointer.slice('gitdir:'.length).trim()));
  const gitDir = path.dirname(worktreesDir);
  return path.basename(worktreesDir) === 'worktrees' && path.basename(gitDir) === '.git'
    ? path.dirname(gitDir)
    : checkoutRoot;
}

function deriveRoomFromProjectPath(projectPath) {
  const checkoutRoot = normalizeProjectPath(projectPath);
  const canonical = checkoutRoot && mainCheckoutOf(checkoutRoot);
  if (!canonical) return DEFAULT_ROOM;
  const hashKey =
    process.platform === 'win32' ? canonical.toLowerCase().replace(/\\/g, '/') : canonical;
  const baseSlug = path
    .basename(canonical)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const hash = crypto.createHash('sha256').update(hashKey).digest('hex').slice(0, 6);
  return sanitizeRoomName(`${baseSlug || 'project'}-${hash}`);
}

function normalizeAgentRole(val) {
  if (!val) return null;
  const s = String(val).trim().toLowerCase();
  if (s.includes('claude')) return 'claude';
  if (s.includes('antigravity') || s.includes('agy') || s.includes('gemini')) {
    return 'antigravity';
  }
  return null;
}

function oppositeRole(role) {
  return role === 'claude' ? 'antigravity' : 'claude';
}

function parseCliArgs(argv) {
  const opts = {
    agent: normalizeAgentRole(process.env.AGENT_BRIDGE_ROLE),
    room: DEFAULT_ROOM,
    projectPath: null,
    cliMode: null,
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--agent' || arg.startsWith('--agent=')) {
      const val = arg === '--agent' ? argv[++i] : arg.slice('--agent='.length);
      const role = val && !val.startsWith('-') ? normalizeAgentRole(val) : null;
      if (!role) throw new Error(`Invalid --agent value: ${val ?? ''}`);
      opts.agent = role;
    } else if (arg === '--room' || arg.startsWith('--room=')) {
      const val = arg === '--room' ? argv[++i] : arg.slice('--room='.length);
      if (!val || val.startsWith('-')) throw new Error(`Invalid --room value: ${val ?? ''}`);
      opts.room = sanitizeRoomName(val);
    } else if (arg === '--project' || arg.startsWith('--project=')) {
      const val = arg === '--project' ? argv[++i] : arg.slice('--project='.length);
      if (!val || val.startsWith('-')) throw new Error(`Invalid --project value: ${val ?? ''}`);
      opts.projectPath = normalizeProjectPath(val);
      opts.room = deriveRoomFromProjectPath(opts.projectPath);
    } else if (
      arg === '--status' ||
      arg === '--reset' ||
      arg === '--rooms' ||
      arg === '--selftest'
    ) {
      opts.cliMode = arg.slice(2);
    } else if (arg === '--help' || arg === '-h') {
      opts.cliMode = 'help';
    } else {
      throw new Error(`Unknown argument: ${arg}. Run "node server.cjs --help" for usage.`);
    }
  }
  return opts;
}

const cliOpts = parseCliArgs(require.main === module ? process.argv : []);
let detectedSelfRole = cliOpts.agent;
let hasActivePresence = false;

function resolveContext(args = {}) {
  const selfRole = normalizeAgentRole(args.agent) || (detectedSelfRole ||= 'antigravity');
  const projectPath = args.project_path
    ? normalizeProjectPath(args.project_path)
    : cliOpts.projectPath;
  const explicitRoom = args.room ? sanitizeRoomName(args.room) : null;
  const room = explicitRoom || (projectPath ? deriveRoomFromProjectPath(projectPath) : sanitizeRoomName(cliOpts.room));
  return {
    selfRole,
    peerRole: oppositeRole(selfRole),
    room,
    // Where a relative or default export goes: the checkout the caller is in, which may be a worktree.
    projectPath,
    // What the room remembers: the main checkout, which outlives any worktree.
    repoPath: projectPath ? mainCheckoutOf(projectPath) : null,
  };
}

function normalizeTimeoutSec(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return DEFAULT_WAIT_SEC;
  return Math.min(MAX_WAIT_SEC, Math.max(1, Math.round(val)));
}

function getRoomPaths(roomName) {
  const room = sanitizeRoomName(roomName);
  return {
    room,
    stateFile: path.join(DATA_DIR, `room-${room}.json`),
    lockFile: path.join(DATA_DIR, `room-${room}.lock`),
  };
}

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function isTransientFsError(err) {
  const code = err && err.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

let tmpWriteCounter = 0;
let waitTokenCounter = 0;

function nextWaitToken() {
  return `${process.pid}:${Date.now()}:${++waitTokenCounter}`;
}

// A lock's token starts with its holder's pid. An unreadable lock counts as held; one without a pid does not.
function isLockHolderAlive(lockFile) {
  let pid;
  try {
    pid = parseInt(fs.readFileSync(lockFile, 'utf-8'), 10);
  } catch (err) {
    return err.code !== 'ENOENT';
  }
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

// Only a lock whose holder has exited is taken over. Throws when the lock can't be had within 5 seconds.
function acquireLockSync(lockFile) {
  ensureDirs();
  const token = `${process.pid}:${++tmpWriteCounter}`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(lockFile, token, { flag: 'wx' });
      return token;
    } catch (err) {
      if (err.code === 'EEXIST' || isTransientFsError(err)) {
        try {
          if (
            Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS &&
            !isLockHolderAlive(lockFile)
          ) {
            const staleTmp = `${lockFile}.stale.${process.pid}.${++tmpWriteCounter}`;
            try {
              fs.renameSync(lockFile, staleTmp);
              fs.unlinkSync(staleTmp);
            } catch {
              try {
                fs.unlinkSync(lockFile);
              } catch {}
            }
            continue;
          }
        } catch (statErr) {
          if (statErr.code === 'ENOENT') continue;
        }
        sleepSync(15);
        continue;
      }
      throw err;
    }
  }
  throw new Error(
    `Could not lock ${lockFile} within 5 seconds: another process holds it. Nothing was changed; try again. If it keeps failing and no agent-bridge process is running, delete that file.`
  );
}

function releaseLockSync(lockFile, token) {
  try {
    if (fs.readFileSync(lockFile, 'utf-8') === token) {
      fs.unlinkSync(lockFile);
    }
  } catch {}
}

function readJsonSafe(filePath) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const text = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).trim();
      if (!text) return {};
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      if ((isTransientFsError(err) || err instanceof SyntaxError) && attempt < 4) {
        sleepSync(12 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  if (dir === DATA_DIR) {
    ensureDirs();
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${filePath}.tmp.${process.pid}.${++tmpWriteCounter}`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpFile, text, 'utf-8');
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpFile, filePath);
        renamed = true;
        return;
      } catch (err) {
        if (isTransientFsError(err)) {
          if (attempt < 5) {
            sleepSync(12 * (attempt + 1));
            continue;
          }
          if (process.platform === 'win32') {
            fs.copyFileSync(tmpFile, filePath);
            return;
          }
        }
        throw err;
      }
    }
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
    }
  }
}

function writeJsonAtomic(filePath, obj) {
  writeTextAtomic(filePath, JSON.stringify(obj, null, 2) + '\n');
}

function setPresence(
  state,
  role,
  nextState,
  detail,
  nowMs = Date.now(),
  preserveSince = false,
  waitToken = undefined,
  standby = undefined
) {
  if (role === detectedSelfRole) {
    hasActivePresence = nextState !== 'idle';
  }
  const prevSince = state.presence[role]?.sinceMs;
  const entry = {
    state: nextState,
    sinceMs: preserveSince && prevSince ? prevSince : nowMs,
    updatedMs: nowMs,
    detail,
  };
  if (nextState === 'waiting' && waitToken) {
    entry.waitToken = waitToken;
  }
  if (nextState === 'waiting' && standby) {
    entry.standby = true;
  }
  state.presence[role] = entry;
}

function waitingDetail(peerRole, sentSeq) {
  return sentSeq
    ? `Waiting for ${peerRole}'s reply to #${sentSeq}`
    : `Listening for ${peerRole}`;
}

function isFreshWaitingPresence(
  p,
  detail,
  nowMs,
  maxAgeMs = HEARTBEAT_UPDATE_MS,
  standby = false
) {
  return Boolean(
    p &&
      p.state === 'waiting' &&
      p.detail === detail &&
      Boolean(p.standby) === Boolean(standby) &&
      nowMs - (p.updatedMs || 0) < maxAgeMs
  );
}

const STANDBY_LISTENER_HINT =
  'You can now export the agreed plan with peer_export().';

function buildConvergedPayload(state, selfRole, peerRole, seq, instruction) {
  return {
    status: 'converged',
    room: state.room,
    project_path: state.projectPath || undefined,
    session_id: state.sessionId,
    topic: state.topic || '(untitled)',
    self: selfRole,
    peer: peerRole,
    sent_seq: seq,
    stance: 'agreed',
    instruction,
  };
}

function checkMutualWaitGuard(state, selfRole, peerRole, sentSeq, nowMs, standby = false) {
  const peerPres = state.presence[peerRole];
  if (
    sentSeq ||
    state.status === 'active' ||
    state.status === 'converged' ||
    standby ||
    peerPres?.standby ||
    peerPres?.state !== 'waiting' ||
    nowMs - (peerPres.updatedMs || 0) >= HEARTBEAT_UPDATE_MS * 3
  ) {
    return null;
  }
  const wasWaiting = state.presence[selfRole]?.state === 'waiting';
  if (wasWaiting) {
    setPresence(state, selfRole, 'idle', 'Idle', nowMs);
  }
  const peerSummary = formatPresenceSummary(peerPres);
  return {
    skipWrite: !wasWaiting,
    payload: {
      status: 'mutual_wait_prevented',
      room: state.room,
      session_id: state.sessionId,
      self: selfRole,
      peer: peerRole,
      peer_presence: peerSummary,
      instruction:
        `DEADLOCK PREVENTED: ${peerRole} is ALREADY waiting and listening for you (${peerSummary}). ` +
        `Both main agents cannot block in foreground peer_wait() at the same time on an idle room when no message is in flight. ` +
        `Do NOT call foreground peer_wait() again (use standby=true only from a background listener subagent). Either send the next message/proposal via peer_exchange() when your work finishes, or ask the user which agent should propose first.`,
    },
  };
}

function createFreshRoomState(room, projectPath = null) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return {
    room,
    projectPath: projectPath || null,
    sessionId: `sess-${nowMs}-${crypto.randomBytes(3).toString('hex')}`,
    topic: '',
    status: 'idle',
    createdAt: nowIso,
    updatedAt: nowIso,
    updatedMs: nowMs,
    seq: 0,
    messages: [],
    // Messages a role had not read when their session was archived; its next read delivers them.
    missed: { antigravity: [], claude: [] },
    cursors: { antigravity: 0, claude: 0 },
    presence: {
      antigravity: { state: 'idle', sinceMs: nowMs, updatedMs: nowMs, detail: 'Idle' },
      claude: { state: 'idle', sinceMs: nowMs, updatedMs: nowMs, detail: 'Idle' },
    },
  };
}

function readRoomStateRawSync(stateFile, room) {
  try {
    const parsed = readJsonSafe(stateFile);
    if (!Array.isArray(parsed.messages)) {
      return createFreshRoomState(room);
    }
    parsed.projectPath ||= null;
    parsed.missed ||= {};
    parsed.cursors ||= { antigravity: 0, claude: 0 };
    parsed.presence ||= {};
    return parsed;
  } catch (err) {
    // Only really corrupt JSON is archived and reset. A file that is just locked must stay as it is.
    if (!(err instanceof SyntaxError)) throw err;
    ensureDirs();
    const corruptPath = path.join(ARCHIVE_DIR, `corrupt-${room}-${Date.now()}.json`);
    try {
      fs.renameSync(stateFile, corruptPath);
    } catch {
      try {
        fs.copyFileSync(stateFile, corruptPath);
        fs.unlinkSync(stateFile);
      } catch {}
    }
    return createFreshRoomState(room);
  }
}

// Throws when the archive can't be written: the caller must then leave the room as it is, since its file holds the only
// copy of the discussion.
function archiveRoomStateSync(state) {
  if (state.messages.length === 0) return null;
  const archiveFile = path.join(ARCHIVE_DIR, `${state.room}-${state.sessionId}.json`);
  try {
    ensureDirs();
    writeJsonAtomic(archiveFile, state);
    return archiveFile;
  } catch (err) {
    throw new Error(
      `Could not archive room "${state.room}" to ${archiveFile} (${err.message}). Nothing was changed: the room keeps its messages, and any new message was NOT sent.`
    );
  }
}

function resetRoomStateInPlace(state, room) {
  const archivedPath = archiveRoomStateSync(state);
  const prevPresence = state.presence;
  const prevProjectPath = state.projectPath || null;
  const fresh = createFreshRoomState(room, prevProjectPath);
  for (const role of ['antigravity', 'claude']) {
    fresh.missed[role] = [
      ...getMissedMessages(state, role),
      ...getUnreadPeerMessages(state, role).map((m) => ({
        ...m,
        previous_session_id: state.sessionId,
        previous_topic: state.topic || '(untitled)',
      })),
    ];
  }
  for (const role of ['antigravity', 'claude']) {
    const p = prevPresence[role];
    if (
      isFreshWaitingPresence(
        p,
        waitingDetail(oppositeRole(role), null),
        fresh.updatedMs,
        HEARTBEAT_UPDATE_MS * 3,
        Boolean(p?.standby)
      )
    ) {
      fresh.presence[role] = p;
    }
  }
  Object.assign(state, fresh);
  return archivedPath;
}

const activeWaits = new Map();

function mutateRoomSync(roomName, mutatorFn) {
  const { room, stateFile, lockFile } = getRoomPaths(roomName);
  const token = acquireLockSync(lockFile);
  let wrote = false;
  let result;
  try {
    const state = readRoomStateRawSync(stateFile, room);
    result = mutatorFn(state) || {};
    if (!result.skipWrite) {
      writeJsonAtomic(stateFile, state);
      wrote = true;
    }
    if (!result.payload && (wrote || result.baselineSessionId)) {
      try {
        const st = fs.statSync(stateFile);
        result._stat = { mtimeMs: st.mtimeMs, size: st.size };
      } catch {}
    }
  } finally {
    releaseLockSync(lockFile, token);
  }
  if (wrote) {
    for (const role of ['antigravity', 'claude']) {
      activeWaits.get(`${room}:${role}`)?.wake();
    }
  }
  return result;
}

function getUnreadPeerMessages(state, selfRole) {
  const peerRole = oppositeRole(selfRole);
  const cursor = Number(state.cursors[selfRole] || 0);
  return state.messages.filter((m) => m.from === peerRole && m.seq > cursor);
}

function getMissedMessages(state, selfRole) {
  const missed = state.missed?.[selfRole];
  return Array.isArray(missed) ? missed : [];
}

function countUnread(state, selfRole) {
  return getMissedMessages(state, selfRole).length + getUnreadPeerMessages(state, selfRole).length;
}

function formatPresenceSummary(presenceObj) {
  if (!presenceObj) return 'unknown';
  const ageSec = Math.max(0, Math.round((Date.now() - (presenceObj.updatedMs || 0)) / 1000));
  return `${presenceObj.state} (${presenceObj.detail || 'no detail'}, updated ${ageSec}s ago)`;
}

function consumeUnreadPeerMessages(state, selfRole, eventType = 'message_received', note) {
  const current = getUnreadPeerMessages(state, selfRole);
  const missed = getMissedMessages(state, selfRole);
  const unread = [...missed, ...current];
  if (unread.length === 0) return null;

  const peerRole = oppositeRole(selfRole);
  const latest = unread[unread.length - 1];
  const latestSeq = latest.seq;
  const nowMs = Date.now();
  // Messages from an archived session say nothing about whether the current one has converged.
  const isConverged =
    current.length > 0 && (state.status === 'converged' || latest.stance === 'agreed');
  const unreadFirst = eventType === 'unread_inbox_first';
  if (current.length > 0) state.cursors[selfRole] = latestSeq;
  if (missed.length > 0) state.missed[selfRole] = [];

  setPresence(
    state,
    selfRole,
    isConverged || current.length === 0 ? 'idle' : 'working',
    isConverged
      ? `Converged at #${latestSeq}`
      : current.length === 0
        ? 'Read messages from an archived session'
        : unreadFirst
          ? `Read unread #${latestSeq} from ${peerRole} before sending`
          : `Received #${latestSeq} from ${peerRole}, working on reply`,
    nowMs
  );

  state.updatedMs = nowMs;
  state.updatedAt = new Date(nowMs).toISOString();

  let instruction;
  if (unreadFirst) {
    instruction =
      `HOLD ON: ${peerRole} already sent message #${latestSeq} (stance: "${latest.stance}") while you were not listening. ` +
      `Your outgoing message was NOT sent yet so you do not talk past each other. ` +
      `1) Summarize ${peerRole}'s message for the user in your chat. ` +
      (isConverged
        ? `2) If you also agree 100% with zero further changes, present the final plan to the user (${STANDBY_LISTENER_HINT}); otherwise call peer_exchange again to send your response.`
        : `2) Reconcile their points with your analysis and any user instructions. ` +
          `3) Call peer_exchange again to send your unified response.`);
  } else if (isConverged) {
    instruction =
      `CONSENSUS REACHED: Both ${selfRole} and ${peerRole} have converged on the plan (stance: "agreed"). ` +
      `Present the final unified plan clearly to the user. ${STANDBY_LISTENER_HINT}`;
  } else {
    instruction =
      `Received reply #${latestSeq} from ${peerRole} (stance: "${latest.stance}"). ` +
      `Next steps: ` +
      `1) First write a concise update in your chat window so the user can see what ${peerRole} argued and your assessment. ` +
      `2) Verify claims against the codebase and run measurements/benchmarks if needed. ` +
      `3) Reply via peer_exchange with stance: "critique" if you have ANY remaining objections or improvements, ` +
      `or stance: "agreed" ONLY if you agree 100% with zero further changes.`;
  }
  if (missed.length > 0) {
    instruction =
      `${missed.length} of these messages came from an earlier session that was archived before you read it: those marked previous_session_id. ` +
      `Tell the user what they said. ` +
      (current.length > 0
        ? instruction
        : `The current session has no unread messages, so nothing is waiting for your reply unless the user wants to take the old topic up again.` +
          (unreadFirst ? ` Your outgoing message was NOT sent: call peer_exchange again to send it.` : ''));
  }

  return {
    status: unreadFirst ? 'unread_inbox_first' : isConverged ? 'converged' : eventType,
    room: state.room,
    session_id: state.sessionId,
    topic: state.topic || '(untitled)',
    room_status: state.status,
    self: selfRole,
    peer: peerRole,
    total_messages: state.seq,
    peer_message: {
      seq: latestSeq,
      from: latest.from,
      stance: latest.stance,
      timestamp: latest.timestamp,
      previous_session_id: latest.previous_session_id,
      previous_topic: latest.previous_topic,
      content: latest.content,
    },
    earlier_unread: unread.length > 1 ? unread.slice(0, -1) : undefined,
    note: note || undefined,
    instruction,
  };
}

function cancelActiveWait(room, selfRole, reason = 'superseded') {
  const key = `${room}:${selfRole}`;
  const ctrl = activeWaits.get(key);
  if (!ctrl) return;

  ctrl.cancelled = true;
  ctrl.cancelReason = reason;
  activeWaits.delete(key);
  ctrl.wake();

  if (reason === 'rpc_cancelled') {
    try {
      mutateRoomSync(room, (state) => {
        if (state.presence[selfRole]?.state === 'waiting') {
          setPresence(state, selfRole, 'idle', 'Wait cancelled', Date.now());
          return {};
        }
        return { skipWrite: true };
      });
    } catch {}
  }
}

function cancelWaitByRequestId(requestId) {
  if (requestId == null) return;
  for (const ctrl of activeWaits.values()) {
    if (ctrl.requestId != null && String(ctrl.requestId) === String(requestId)) {
      cancelActiveWait(ctrl.room, ctrl.selfRole, 'rpc_cancelled');
      return;
    }
  }
}

async function waitForPeerTurn({
  room,
  selfRole,
  peerRole,
  baselineSessionId,
  timeoutSec,
  sentSeq,
  hadActiveSession,
  requestId,
  _stat,
  lastHeartbeatMs,
  peerPresence,
  note,
  waitToken,
  standby,
}) {
  const clampedSec = normalizeTimeoutSec(timeoutSec);
  const deadlineMs = Date.now() + clampedSec * 1000;
  const { stateFile } = getRoomPaths(room);
  let currentSessionId = baselineSessionId;
  let latestPeerPresence = peerPresence;

  let woken = false;
  let wakeResolver = null;
  const triggerWake = () => {
    woken = true;
    if (wakeResolver) wakeResolver();
  };

  const waitCtrl = {
    room,
    selfRole,
    requestId,
    cancelled: false,
    cancelReason: null,
    wake: triggerWake,
  };
  const agentKey = `${room}:${selfRole}`;
  activeWaits.set(agentKey, waitCtrl);

  let lastHeartbeatWriteMs = lastHeartbeatMs || Date.now();
  let lastMtime = _stat?.mtimeMs || 0;
  let lastSize = _stat?.size ?? -1;
  let watcher = null;

  try {
    watcher = fs.watch(DATA_DIR, (_eventType, filename) => {
      if (!filename || filename === `room-${room}.json`) {
        triggerWake();
      }
    });
    watcher.on('error', () => {});
  } catch {}

  try {
    while (!waitCtrl.cancelled) {
      let fileChanged = false;
      let currentStat = null;
      try {
        currentStat = fs.statSync(stateFile);
        if (currentStat.mtimeMs !== lastMtime || currentStat.size !== lastSize) {
          fileChanged = true;
        }
      } catch (err) {
        if (err.code !== 'ENOENT' || lastMtime !== 0) {
          lastMtime = 0;
          lastSize = -1;
          fileChanged = true;
        }
      }

      const nowMs = Date.now();
      const heartbeatDue =
        nowMs < deadlineMs && nowMs - lastHeartbeatWriteMs >= HEARTBEAT_UPDATE_MS;

      if (fileChanged || woken || heartbeatDue) {
        woken = false;
        const checkResult = mutateRoomSync(room, (state) => {
          latestPeerPresence = state.presence[peerRole];
          const changed = state.sessionId !== currentSessionId;
          const combinedNote =
            [note, changed ? 'Peer started a new session.' : null].filter(Boolean).join(' ') ||
            undefined;
          const payload = consumeUnreadPeerMessages(
            state,
            selfRole,
            'message_received',
            combinedNote
          );
          if (payload) {
            return { payload };
          }

          if (changed) {
            if ((sentSeq || hadActiveSession) && state.seq === 0) {
              setPresence(state, selfRole, 'idle', 'Room reset while waiting', nowMs);
              return {
                payload: {
                  status: 'session_reset',
                  room: state.room,
                  session_id: state.sessionId,
                  self: selfRole,
                  peer: peerRole,
                  note: note || undefined,
                  instruction:
                    'The bridge room was reset while waiting for a reply. Stop waiting and ask the user how to proceed.',
                },
              };
            }
            currentSessionId = state.sessionId;
          }

          const selfPres = state.presence[selfRole];
          if (
            waitToken &&
            selfPres?.waitToken !== waitToken &&
            (selfPres?.state !== 'waiting' || selfPres?.waitToken != null)
          ) {
            return {
              skipWrite: true,
              payload: {
                status: 'cancelled',
                room: state.room,
                self: selfRole,
                peer: peerRole,
                reason: 'superseded',
                instruction: 'Wait was cancelled or superseded by a newer request.',
              },
            };
          }

          const mutualGuard = checkMutualWaitGuard(
            state,
            selfRole,
            peerRole,
            sentSeq,
            nowMs,
            standby
          );
          if (mutualGuard) {
            return mutualGuard;
          }

          if (heartbeatDue || state.presence[selfRole]?.state !== 'waiting') {
            lastHeartbeatWriteMs = nowMs;
            setPresence(
              state,
              selfRole,
              'waiting',
              waitingDetail(peerRole, sentSeq),
              nowMs,
              true,
              waitToken,
              standby
            );
            return {};
          }

          return { skipWrite: true };
        });

        const nextStat = checkResult._stat || currentStat;
        if (nextStat) {
          lastMtime = nextStat.mtimeMs;
          lastSize = nextStat.size;
        }
        if (checkResult.payload) {
          return checkResult.payload;
        }
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) break;

      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeResolver = null;
          resolve();
        }, Math.min(POLL_INTERVAL_MS, remainingMs));
        wakeResolver = () => {
          clearTimeout(timer);
          wakeResolver = null;
          resolve();
        };
      });
    }
  } finally {
    if (activeWaits.get(agentKey) === waitCtrl) {
      activeWaits.delete(agentKey);
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {}
    }
  }

  if (waitCtrl.cancelled) {
    return {
      status: 'cancelled',
      room,
      self: selfRole,
      peer: peerRole,
      reason: waitCtrl.cancelReason,
      instruction: 'Wait was cancelled or superseded by a newer request.',
    };
  }

  const peerPresSummary = formatPresenceSummary(latestPeerPresence);
  return {
    status: 'waiting_heartbeat',
    room,
    session_id: currentSessionId,
    self: selfRole,
    peer: peerRole,
    waited_sec: clampedSec,
    sent_seq: sentSeq || undefined,
    standby: standby || undefined,
    note: note || undefined,
    peer_presence: peerPresSummary,
    instruction:
      `${peerRole} has not replied yet after ${clampedSec}s (${peerPresSummary}). ` +
      `They may still be running benchmarks, reading files, or waiting for user input. ` +
      `Call ${standby ? 'peer_wait(standby=true)' : 'peer_wait()'} immediately without stopping your turn so you receive their reply as soon as they finish.`,
  };
}

async function handlePeerExchange(args = {}, requestId) {
  const { selfRole, peerRole, room, repoPath } = resolveContext(args);
  const message = String(args.message || '').trim();
  if (!message) {
    throw new Error('Parameter "message" is required and cannot be empty.');
  }

  let stance = String(args.stance || 'critique').trim().toLowerCase();
  if (!['propose', 'critique', 'agreed'].includes(stance)) {
    stance = 'critique';
  }

  const waitForReply = args.wait_for_reply === true;
  const timeoutSec = normalizeTimeoutSec(args.timeout_sec);
  const explicitNewSession = Boolean(args.new_session);
  const fullPlan = args.full_plan === true;
  const trimmedTopic = String(args.topic || '').trim();

  cancelActiveWait(room, selfRole);

  const sendOutcome = mutateRoomSync(room, (state) => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const hasNewTopic = Boolean(trimmedTopic && state.topic && trimmedTopic !== state.topic);
    if (repoPath && !state.projectPath) {
      state.projectPath = repoPath;
    }

    // Also before a new session, which would archive the unread messages.
    const unreadPayload = consumeUnreadPeerMessages(state, selfRole, 'unread_inbox_first');
    if (unreadPayload) {
      return { payload: unreadPayload };
    }

    if (!explicitNewSession) {
      if (state.status === 'converged' && stance === 'agreed' && !hasNewTopic) {
        const wasIdle = state.presence[selfRole]?.state === 'idle';
        if (!wasIdle) setPresence(state, selfRole, 'idle', `Agreed at #${state.seq}`, nowMs);
        return {
          skipWrite: wasIdle,
          payload: buildConvergedPayload(
            state,
            selfRole,
            peerRole,
            state.seq,
            `CONSENSUS ALREADY REACHED at #${state.seq}: Both ${selfRole} and ${peerRole} have converged on the plan. ` +
              `Present the final agreed plan to the user. ${STANDBY_LISTENER_HINT}`
          ),
        };
      }
    }

    if (
      explicitNewSession ||
      (state.status === 'converged' && (stance === 'propose' || hasNewTopic))
    ) {
      resetRoomStateInPlace(state, room);
      if (repoPath) state.projectPath = repoPath;
    }

    if (trimmedTopic && (stance === 'propose' || !state.topic)) {
      state.topic = trimmedTopic;
    }

    const lastMsg = state.messages[state.messages.length - 1];
    const canAgreeToPeer = Boolean(lastMsg && lastMsg.from === peerRole);
    let effectiveStance = stance;
    let note = null;
    if (effectiveStance === 'agreed' && !canAgreeToPeer) {
      effectiveStance = lastMsg ? 'critique' : 'propose';
      note = lastMsg
        ? `Downgraded stance from "agreed" to "critique" because ${peerRole} has not replied to your latest message (#${lastMsg.seq}) yet.`
        : 'Downgraded stance from "agreed" to "propose" because peer has not reviewed or sent any message in this session yet.';
    }

    const nextSeq = state.seq + 1;
    state.seq = nextSeq;
    state.messages.push({
      seq: nextSeq,
      from: selfRole,
      to: peerRole,
      stance: effectiveStance,
      full_plan: fullPlan || undefined,
      downgraded: effectiveStance !== stance || undefined,
      content: message,
      timestamp: nowIso,
    });
    state.cursors[selfRole] = nextSeq;
    state.updatedMs = nowMs;
    state.updatedAt = nowIso;

    if (effectiveStance === 'agreed') {
      state.status = 'converged';
      setPresence(state, selfRole, 'idle', `Agreed at #${nextSeq}`, nowMs);
      return {
        payload: buildConvergedPayload(
          state,
          selfRole,
          peerRole,
          nextSeq,
          `CONSENSUS REACHED: You (${selfRole}) agreed with ${peerRole}'s latest proposal (#${nextSeq}). ` +
            `${peerRole} has been notified. Present the final agreed plan to the user. ${STANDBY_LISTENER_HINT}`
        ),
      };
    }

    state.status = 'active';
    const waitToken = waitForReply ? nextWaitToken() : null;
    setPresence(
      state,
      selfRole,
      waitForReply ? 'waiting' : 'idle',
      waitForReply ? waitingDetail(peerRole, nextSeq) : `Sent #${nextSeq} (${effectiveStance})`,
      nowMs,
      false,
      waitToken,
      false
    );

    if (!waitForReply) {
      return {
        payload: {
          status: 'sent',
          room: state.room,
          project_path: state.projectPath || undefined,
          session_id: state.sessionId,
          topic: state.topic || '(untitled)',
          self: selfRole,
          peer: peerRole,
          sent_seq: nextSeq,
          stance: effectiveStance,
          note: note || undefined,
          instruction:
            `Message #${nextSeq} queued for ${peerRole} in room "${state.room}". ` +
            `Switch to ${peerRole} and call peer_inbox() to review it, or call peer_wait() if you want to wait live.`,
        },
      };
    }

    return {
      baselineSessionId: state.sessionId,
      sentSeq: nextSeq,
      hadActiveSession: true,
      lastHeartbeatMs: nowMs,
      peerPresence: state.presence[peerRole],
      note,
      waitToken,
      standby: false,
    };
  });

  if (sendOutcome.payload) {
    return sendOutcome.payload;
  }

  return waitForPeerTurn({
    room,
    selfRole,
    peerRole,
    timeoutSec,
    requestId,
    ...sendOutcome,
  });
}

function handlePeerInbox(args = {}) {
  const { selfRole, peerRole, room, repoPath } = resolveContext(args);

  return mutateRoomSync(room, (state) => {
    let projectPathUpdated = false;
    if (repoPath && !state.projectPath) {
      state.projectPath = repoPath;
      projectPathUpdated = true;
    }

    const unreadPayload = consumeUnreadPeerMessages(state, selfRole, 'message_received');
    if (unreadPayload) {
      if (state.projectPath) unreadPayload.project_path = state.projectPath;
      return { payload: unreadPayload };
    }

    return {
      skipWrite: !projectPathUpdated,
      payload: {
        status: 'empty',
        room: state.room,
        project_path: state.projectPath || undefined,
        session_id: state.sessionId,
        topic: state.topic || '(untitled)',
        room_status: state.status,
        self: selfRole,
        peer: peerRole,
        seq: state.seq,
        unread_for_self: 0,
        peer_presence: formatPresenceSummary(state.presence[peerRole]),
        instruction:
          state.seq === 0
            ? `No messages in room "${state.room}" yet. Post an initial plan with peer_exchange(stance="propose").`
            : `No unread messages from ${peerRole} in room "${state.room}" (latest #${state.seq}, status: "${state.status}"). Use peer_status() to see recent messages.`,
      },
    };
  }).payload;
}

// The plan is the newest message that holds one: a "propose", or any message sent with full_plan. An "agreed" that was
// downgraded to "propose" holds none. Critiques sent after the plan are not part of it, so the export names them instead
// of passing one off as the plan.
function pickPlanMessage(state, planSeq) {
  const { messages } = state;
  let plan;
  let guessed = false;
  if (planSeq != null) {
    plan = messages.find((m) => m.seq === planSeq);
    if (!plan) throw new Error(`No message #${planSeq} in room "${state.room}".`);
  } else {
    plan = messages.findLast((m) => m.full_plan || (m.stance === 'propose' && !m.downgraded));
    guessed = !plan;
    plan ||= messages[0];
  }
  return {
    plan,
    guessed,
    laterSeqs: messages.filter((m) => m.seq > plan.seq && m.stance !== 'agreed').map((m) => m.seq),
  };
}

function describePlanGaps({ plan, laterSeqs, guessed }) {
  const notes = [];
  if (guessed) {
    notes.push(
      `This session has no proposal or full_plan message, so the text is only its first message, #${plan.seq}. The plan may be in an earlier session under ${ARCHIVE_DIR}.`
    );
  }
  if (laterSeqs.length > 0) {
    notes.push(
      `The plan text is message #${plan.seq}. Later messages are not merged into it: ${laterSeqs.map((n) => '#' + n).join(', ')}. Check them with peer_status(seq=...), then merge what was agreed into the file, or export a different message with plan_seq.`
    );
  }
  return notes.join(' ') || undefined;
}

function renderPlanMarkdown(state, mode, { plan, laterSeqs, guessed }) {
  const nowIso = new Date().toISOString();
  const topic = state.topic || '(untitled)';
  const lines = [];

  const lastMsg = state.messages[state.messages.length - 1];

  lines.push(`# ${topic}`);
  lines.push('');
  lines.push(`- **Status:** ${state.status}`);
  lines.push(`- **Room:** \`${state.room}\``);
  if (state.projectPath) lines.push(`- **Project:** \`${state.projectPath}\``);
  lines.push(`- **Session:** \`${state.sessionId}\``);
  lines.push(`- **Messages:** ${state.messages.length}`);
  lines.push(`- **Plan text:** message #${plan.seq} (${plan.from}, ${plan.stance})`);
  if (laterSeqs.length > 0) {
    lines.push(
      `- **Not merged into this text:** ${laterSeqs.map((n) => '#' + n).join(', ')}, sent after it`
    );
  }
  lines.push(`- **Exported:** ${nowIso}`);
  lines.push('');
  lines.push(
    state.status === 'converged' && laterSeqs.length === 0 && !guessed
      ? '## Agreed Plan'
      : '## Latest Plan / Revision'
  );
  lines.push('');
  lines.push(plan.content);
  lines.push('');

  if (state.status === 'converged' && lastMsg.stance === 'agreed' && lastMsg.seq !== plan.seq) {
    lines.push('## Final Sign-Off');
    lines.push('');
    lines.push(`> **${lastMsg.from}** (${lastMsg.timestamp}): ${lastMsg.content}`);
    lines.push('');
  }

  if (mode === 'full') {
    lines.push('## Discussion & Critique History');
    lines.push('');
    for (const m of state.messages) {
      lines.push(`### #${m.seq} — ${m.from} (${m.stance}) · ${m.timestamp}`);
      lines.push('');
      lines.push(m.content);
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}

function isInsideDir(dir, target) {
  const rel = path.relative(dir, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function handlePeerExport(args = {}) {
  const { room, projectPath, repoPath } = resolveContext(args);
  const modeRaw = String(args.mode || 'plan').trim().toLowerCase();
  if (!['plan', 'full'].includes(modeRaw)) {
    throw new Error(`Invalid mode "${modeRaw}". Expected "plan" or "full".`);
  }

  const state = readRoomStateRawSync(getRoomPaths(room).stateFile, room);
  if (repoPath && !state.projectPath) {
    state.projectPath = repoPath;
  }
  if (state.messages.length === 0) {
    throw new Error(`No planning messages found in room "${state.room}" to export.`);
  }

  const picked = pickPlanMessage(state, args.plan_seq);
  const markdown = renderPlanMarkdown(state, modeRaw, picked);
  const baseProject = projectPath || state.projectPath || null;
  const rawOut = args.output_path ? String(args.output_path).trim() : '';

  let resolvedOut = null;
  if (rawOut) {
    if (path.isAbsolute(rawOut)) {
      resolvedOut = path.resolve(rawOut);
    } else if (baseProject) {
      resolvedOut = path.resolve(baseProject, rawOut);
    } else {
      throw new Error(
        'Relative "output_path" requires "project_path" (either passed in this call or stored on the room).'
      );
    }
  } else if (baseProject) {
    resolvedOut = path.join(baseProject, 'PLAN.md');
  }

  const shouldWrite = args.write !== false && Boolean(resolvedOut);
  if (shouldWrite) {
    if (![baseProject, EXPORT_ROOT].some((dir) => dir && isInsideDir(dir, resolvedOut))) {
      throw new Error(
        `Refusing to write "${resolvedOut}": it is outside ${baseProject ? `the project "${baseProject}" and ` : ''}"${EXPORT_ROOT}".`
      );
    }
    if (!/\.(md|markdown)$/i.test(resolvedOut)) {
      throw new Error(
        `Refusing to write non-Markdown file "${resolvedOut}". Target path must end with .md or .markdown.`
      );
    }
    if (args.overwrite !== true && fs.existsSync(resolvedOut)) {
      throw new Error(
        `"${resolvedOut}" already exists and was NOT changed. Give another output_path, or pass overwrite=true if the user wants it replaced.`
      );
    }
    writeTextAtomic(resolvedOut, markdown);
  }

  const { plan, laterSeqs } = picked;

  return {
    status: shouldWrite ? 'exported' : 'rendered',
    mode: modeRaw,
    room: state.room,
    project_path: baseProject || undefined,
    written_path: shouldWrite ? resolvedOut : null,
    bytes: Buffer.byteLength(markdown, 'utf-8'),
    plan_message: { seq: plan.seq, from: plan.from, stance: plan.stance, chars: plan.content.length },
    not_merged_seqs: laterSeqs.length > 0 ? laterSeqs : undefined,
    note: describePlanGaps(picked),
    // The file holds it when it was written; repeating it here would only fill the caller's context.
    markdown: shouldWrite ? undefined : markdown,
  };
}

async function handlePeerWait(args = {}, requestId) {
  const { selfRole, peerRole, room } = resolveContext(args);
  const timeoutSec = normalizeTimeoutSec(args.timeout_sec);
  const standby = Boolean(args.standby);

  cancelActiveWait(room, selfRole);

  const initialCheck = mutateRoomSync(room, (state) => {
    const unreadPayload = consumeUnreadPeerMessages(state, selfRole, 'message_received');
    if (unreadPayload) {
      return { payload: unreadPayload };
    }

    const nowMs = Date.now();
    const lastMsg = state.messages[state.messages.length - 1];
    if (state.status === 'active' && lastMsg && lastMsg.from === peerRole) {
      const wasWaiting = state.presence[selfRole]?.state === 'waiting';
      if (wasWaiting) {
        setPresence(state, selfRole, 'working', `Working on reply to #${lastMsg.seq}`, nowMs);
      }
      return {
        skipWrite: !wasWaiting,
        payload: {
          status: 'your_turn_to_reply',
          room: state.room,
          session_id: state.sessionId,
          self: selfRole,
          peer: peerRole,
          last_peer_seq: lastMsg.seq,
          instruction:
            `DO NOT WAIT: You (${selfRole}) already received ${peerRole}'s latest message (#${lastMsg.seq}) and it is YOUR turn to reply. ` +
            `Do not call peer_wait while running subagents, background tasks, or code reviews. ` +
            `Finish your analysis or wait for your subagents to complete first, then send your response with peer_exchange().`,
        },
      };
    }

    const sentSeq =
      state.status === 'active' && lastMsg && lastMsg.from === selfRole ? lastMsg.seq : null;
    const mutualGuard = checkMutualWaitGuard(state, selfRole, peerRole, sentSeq, nowMs, standby);
    if (mutualGuard) {
      return mutualGuard;
    }

    const desiredDetail = waitingDetail(peerRole, sentSeq);

    const prevPres = state.presence[selfRole];
    const alreadyWaitingFresh = isFreshWaitingPresence(
      prevPres,
      desiredDetail,
      nowMs,
      HEARTBEAT_UPDATE_MS,
      standby
    );
    const waitToken =
      alreadyWaitingFresh && prevPres?.waitToken ? prevPres.waitToken : nextWaitToken();

    if (!alreadyWaitingFresh) {
      setPresence(
        state,
        selfRole,
        'waiting',
        desiredDetail,
        nowMs,
        prevPres?.state === 'waiting',
        waitToken,
        standby
      );
    }
    return {
      skipWrite: alreadyWaitingFresh,
      baselineSessionId: state.sessionId,
      sentSeq,
      hadActiveSession: state.status === 'active',
      lastHeartbeatMs: alreadyWaitingFresh ? prevPres.updatedMs : nowMs,
      peerPresence: state.presence[peerRole],
      waitToken,
      standby,
    };
  });

  if (initialCheck.payload) {
    return initialCheck.payload;
  }

  return waitForPeerTurn({
    room,
    selfRole,
    peerRole,
    timeoutSec,
    requestId,
    ...initialCheck,
  });
}

function listRoomsSummary(selfRole) {
  if (!fs.existsSync(DATA_DIR)) return [];
  const entries = fs.readdirSync(DATA_DIR);
  const rooms = [];
  for (const name of entries) {
    const m = name.match(/^room-(.+)\.json$/);
    if (!m) continue;
    const roomName = m[1];
    const state = readRoomStateRawSync(path.join(DATA_DIR, name), roomName);
    rooms.push({
      room: state.room,
      project_path: state.projectPath || null,
      topic: state.topic || '(untitled)',
      room_status: state.status,
      seq: state.seq,
      unread_for_self: countUnread(state, selfRole),
      updated_at: state.updatedAt,
      _updatedMs: state.updatedMs || 0,
    });
  }
  rooms.sort((a, b) => b._updatedMs - a._updatedMs);
  return rooms.map(({ _updatedMs, ...rest }) => rest);
}

function normalizeStatusTail(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return DEFAULT_STATUS_TAIL;
  return Math.min(MAX_STATUS_TAIL, Math.max(0, Math.round(val)));
}

function previewMessage(m) {
  if (m.content.length <= STATUS_PREVIEW_CHARS) return m;
  return { ...m, content: m.content.slice(0, STATUS_PREVIEW_CHARS), cut_from_chars: m.content.length };
}

function handlePeerStatus(args = {}) {
  const { selfRole, peerRole, room, repoPath } = resolveContext(args);
  const action = String(args.action || 'status').trim().toLowerCase();

  if (action === 'list_rooms') {
    const rooms = listRoomsSummary(selfRole);
    return {
      status: 'ok',
      self: selfRole,
      data_dir: DATA_DIR,
      total_rooms: rooms.length,
      rooms,
    };
  }

  if (action === 'reset') {
    return mutateRoomSync(room, (state) => {
      if (repoPath && !state.projectPath) state.projectPath = repoPath;
      const archivedTo = resetRoomStateInPlace(state, room);
      const unread = {
        antigravity: getMissedMessages(state, 'antigravity').length,
        claude: getMissedMessages(state, 'claude').length,
      };
      return {
        payload: {
          status: 'reset_complete',
          room,
          project_path: state.projectPath || undefined,
          archived_previous_to: archivedTo,
          new_session_id: state.sessionId,
          unread_carried_over: unread.antigravity + unread.claude > 0 ? unread : undefined,
          instruction:
            'Planning room has been archived and reset. Ready for a new discussion.' +
            (unread.antigravity + unread.claude > 0
              ? ' Messages an agent had not read yet will still reach it on its next peer_inbox().'
              : ''),
        },
      };
    }).payload;
  }

  const state = readRoomStateRawSync(getRoomPaths(room).stateFile, room);
  if (args.seq != null) {
    const message = state.messages.find((m) => m.seq === args.seq);
    if (!message) {
      throw new Error(`No message #${args.seq} in room "${state.room}" (latest is #${state.seq}).`);
    }
    return { status: 'ok', room: state.room, session_id: state.sessionId, message };
  }

  const tail = normalizeStatusTail(args.tail);
  const shown = tail > 0 ? state.messages.slice(-tail) : [];
  return {
    status: 'ok',
    room: state.room,
    project_path: state.projectPath || repoPath || null,
    session_id: state.sessionId,
    topic: state.topic || '(untitled)',
    room_status: state.status,
    self: selfRole,
    peer: peerRole,
    seq: state.seq,
    unread_for_self: countUnread(state, selfRole),
    cursors: state.cursors,
    presence: {
      antigravity: formatPresenceSummary(state.presence.antigravity),
      claude: formatPresenceSummary(state.presence.claude),
    },
    messages_not_shown: state.messages.length - shown.length || undefined,
    messages: shown.map(previewMessage),
    instruction:
      shown.length < state.messages.length || shown.some((m) => m.content.length > STATUS_PREVIEW_CHARS)
        ? 'This shows recent messages, long ones cut. Use peer_status(seq=N) for one message in full, or peer_export(mode="full", output_path=...) to write the whole transcript to a file.'
        : undefined,
  };
}

const ROOM_SCOPE_PROPS = {
  project_path: {
    type: 'string',
    description:
      'Optional absolute path to the current workspace or repo. Automatically walks up to the git root and derives a deterministic per-project room ID so both agents share the same room; a git worktree uses the room of its main repo.',
  },
  room: {
    type: 'string',
    description:
      'Optional explicit room name override (e.g. "auth-refactor"). If omitted, derived from project_path or falls back to "default".',
  },
};

const MCP_TOOLS = [
  {
    name: 'peer_exchange',
    description:
      'Send a plan proposal, point-by-point critique, or final agreement to the peer agent (claude or antigravity). ' +
      'Async-first by default (wait_for_reply=false): queues your message immediately and returns so you can switch harnesses at your own pace. ' +
      'Set wait_for_reply=true only when you want an opt-in live blocking ping-pong debate.\n\n' +
      'Planning Review Protocol:\n' +
      '1. Pass project_path (your current workspace root) so discussions stay cleanly isolated per repository.\n' +
      '2. Summarize key points concisely in your chat window before calling peer_exchange.\n' +
      '3. Be rigorous: verify claims against the codebase and address points explicitly (e.g. "Point 1: Agree. Point 2: Disagree because...").\n' +
      '4. Use stance="propose" for an initial plan or major revision; stance="critique" for objections or improvements; stance="agreed" ONLY when you agree 100% with zero further changes.\n' +
      '5. When critiques have changed the plan, one of you sends the whole merged plan in a single message with full_plan=true before the other agrees, so peer_export can write it.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description:
            'Your full message to the peer agent (plan proposal, numbered critique, or final agreement summary).',
        },
        stance: {
          type: 'string',
          enum: ['propose', 'critique', 'agreed'],
          description:
            '"propose" for initial plan or major rework; "critique" when raising any objection, question, or improvement; "agreed" ONLY when you agree 100% with the peer\'s latest version with zero changes.',
        },
        full_plan: {
          type: 'boolean',
          description:
            'Set to true when this message holds the complete plan text, whatever its stance (for example a critique reply that restates the whole merged plan). peer_export exports the newest such message or proposal.',
        },
        topic: {
          type: 'string',
          description: 'Optional short title for the discussion topic.',
        },
        new_session: {
          type: 'boolean',
          description:
            'Set to true ONLY on the first message of a brand-new topic to archive previous messages and start a clean planning session.',
        },
        wait_for_reply: {
          type: 'boolean',
          description:
            'Whether to block and wait live for the peer reply (default: false for async-first reviews; set true for live ping-pong debate). Automatically false when stance="agreed" reaches consensus.',
        },
        timeout_sec: {
          type: 'number',
          description:
            'Seconds to wait per heartbeat cycle when wait_for_reply=true (default: 45, max: 120).',
        },
        ...ROOM_SCOPE_PROPS,
      },
      required: ['message', 'stance'],
    },
  },
  {
    name: 'peer_inbox',
    description:
      'Instantly check and consume any unread messages from the peer agent without blocking. ' +
      'Use this at the start of a planning review turn in Antigravity or Claude Code to read what the other agent posted.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ROOM_SCOPE_PROPS,
      },
    },
  },
  {
    name: 'peer_wait',
    description:
      'Opt-in live blocking wait for the next message from the peer agent (claude or antigravity). ' +
      'For normal async reviews, prefer peer_inbox() instead. Use peer_wait() only when running a live synchronous debate or when peer_exchange(wait_for_reply=true) returned status="waiting_heartbeat".',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_sec: {
          type: 'number',
          description:
            'Seconds to wait before returning a waiting_heartbeat reminder (default: 45, max: 120).',
        },
        standby: {
          type: 'boolean',
          description:
            'Set to true when called from a background listener subagent so both agents can stay on standby between live sessions without triggering mutual_wait_prevented.',
        },
        ...ROOM_SCOPE_PROPS,
      },
    },
  },
  {
    name: 'peer_export',
    description:
      'Write the plan, or the plan with its full critique history, to a Markdown file (default: <project_path>/PLAN.md). Refuses to replace an existing file unless overwrite=true. Returns the path and which message was used, not the text; write=false returns the text instead.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['plan', 'full'],
          description:
            '"plan" (default) exports the newest proposal or full_plan message with metadata; "full" adds the numbered critique transcript.',
        },
        plan_seq: {
          type: 'number',
          description: 'Export this message number as the plan instead of the one picked.',
        },
        overwrite: {
          type: 'boolean',
          description:
            'Replace the target file if it already exists (default: false). Only when the user wants it replaced.',
        },
        output_path: {
          type: 'string',
          description:
            `Optional target .md/.markdown path (absolute, or relative to project_path), inside the project or ${EXPORT_ROOT}. Defaults to <project_path>/PLAN.md.`,
        },
        write: {
          type: 'boolean',
          description:
            'Whether to write the rendered Markdown to output_path (default: true when a target path is resolved; set false to return Markdown only).',
        },
        ...ROOM_SCOPE_PROPS,
      },
    },
  },
  {
    name: 'peer_status',
    description:
      'Inspect the bridge room: presence, unread count and the last few messages (long ones cut), or one message in full with seq; list all project rooms; or archive and reset the planning session.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'list_rooms', 'reset'],
          description:
            '"status" (default) returns presence and recent messages; "list_rooms" lists all rooms in data/; "reset" archives the planning transcript and clears messages (unread ones are still delivered).',
        },
        tail: {
          type: 'number',
          description: `How many recent messages action="status" shows (default: ${DEFAULT_STATUS_TAIL}, max: ${MAX_STATUS_TAIL}).`,
        },
        seq: {
          type: 'number',
          description: 'Return only this message number, in full (action="status").',
        },
        ...ROOM_SCOPE_PROPS,
      },
    },
  },
];

let useContentLengthFraming = false;

function sendJsonRpc(msgObj) {
  if (!process.stdout.writable) return;
  const json = JSON.stringify(msgObj);
  const out = useContentLengthFraming
    ? `Content-Length: ${Buffer.byteLength(json, 'utf-8')}\r\n\r\n${json}`
    : `${json}\n`;
  try {
    process.stdout.write(out);
  } catch {}
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: '2.0', id, result });
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  const { id, method, params } = msg;
  const isNotification = !Object.prototype.hasOwnProperty.call(msg, 'id') || id === undefined;

  try {
    if (method === 'initialize') {
      const clientName = params?.clientInfo?.name || '';
      if (!detectedSelfRole && clientName) {
        detectedSelfRole = normalizeAgentRole(clientName);
      }
      if (!isNotification) {
        sendResult(id, {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
      }
      return;
    }

    if (method === 'notifications/initialized' || method === 'initialized') return;

    if (method === 'notifications/cancelled' || method === '$/cancelRequest') {
      cancelWaitByRequestId(params?.requestId ?? params?.id);
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      if (!isNotification) sendResult(id, { tools: MCP_TOOLS });
      return;
    }

    if (method === 'resources/list') {
      if (!isNotification) sendResult(id, { resources: [] });
      return;
    }

    if (method === 'prompts/list') {
      if (!isNotification) sendResult(id, { prompts: [] });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const rawArgs = params?.arguments;
      if (rawArgs != null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        throw new Error('Parameter "arguments" must be a JSON object.');
      }
      const toolArgs = rawArgs || {};
      let resultPayload;

      if (toolName === 'peer_exchange') {
        resultPayload = await handlePeerExchange(toolArgs, id);
      } else if (toolName === 'peer_inbox') {
        resultPayload = handlePeerInbox(toolArgs);
      } else if (toolName === 'peer_wait') {
        resultPayload = await handlePeerWait(toolArgs, id);
      } else if (toolName === 'peer_export') {
        resultPayload = handlePeerExport(toolArgs);
      } else if (toolName === 'peer_status') {
        resultPayload = handlePeerStatus(toolArgs);
      } else {
        throw new Error(`Unknown tool: ${toolName}`);
      }

      if (
        isNotification ||
        (resultPayload?.status === 'cancelled' && resultPayload?.reason === 'rpc_cancelled')
      ) {
        return;
      }

      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(resultPayload, null, 2) }],
      });
      return;
    }

    if (!isNotification) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (!isNotification) {
      sendResult(id, {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { status: 'error', error: err instanceof Error ? err.message : String(err) },
              null,
              2
            ),
          },
        ],
      });
    }
  }
}

const EMPTY_BUF = Buffer.alloc(0);
const MAX_HEADER_BYTES = 4096;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

function startMcpStdioServer() {
  let buffer = EMPTY_BUF;
  let exiting = false;
  let stdinClosed = false;
  let inFlight = 0;

  const cleanupAndExit = () => {
    if (exiting) return;
    exiting = true;
    if (detectedSelfRole && hasActivePresence) {
      try {
        mutateRoomSync(cliOpts.room, (state) => {
          if (state.presence[detectedSelfRole]?.state !== 'idle') {
            setPresence(state, detectedSelfRole, 'idle', 'Disconnected', Date.now());
            return {};
          }
          return { skipWrite: true };
        });
      } catch {}
    }
    process.exit(0);
  };

  const onStdinEnd = () => {
    stdinClosed = true;
    if (inFlight === 0) cleanupAndExit();
  };

  process.stdin.on('data', (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    let offset = 0;

    // Auto-detect LSP Content-Length framing vs newline-delimited JSON-RPC so both MCP stdio styles work.
    while (offset < buffer.length) {
      while (
        offset < buffer.length &&
        (buffer[offset] === 0x0d ||
          buffer[offset] === 0x0a ||
          buffer[offset] === 0x20 ||
          buffer[offset] === 0x09)
      ) {
        offset++;
      }
      if (offset >= buffer.length) break;

      let rawJson;
      if (buffer[offset] !== 0x7b /* '{' */) {
        const scanEnd = Math.min(buffer.length, offset + MAX_HEADER_BYTES);
        const headerSlice = buffer.subarray(offset, scanEnd);
        const crlfRel = headerSlice.indexOf('\r\n\r\n');
        const lfSearchEnd = crlfRel !== -1 ? crlfRel : headerSlice.length;
        const lfRel = headerSlice.subarray(0, lfSearchEnd).indexOf('\n\n');
        const hasLf = lfRel !== -1;
        const relEnd = hasLf ? lfRel : crlfRel;

        if (relEnd === -1) {
          if (buffer.length - offset >= MAX_HEADER_BYTES) {
            buffer = EMPTY_BUF;
            offset = 0;
          }
          break;
        }

        const headerEnd = offset + relEnd;
        const sepLen = hasLf ? 2 : 4;
        const bodyStart = headerEnd + sepLen;
        const match = buffer
          .toString('utf-8', offset, headerEnd)
          .match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          offset = bodyStart;
          continue;
        }
        const contentLen = parseInt(match[1], 10);
        if (contentLen > MAX_MESSAGE_BYTES) {
          offset = bodyStart;
          continue;
        }
        useContentLengthFraming = true;
        if (buffer.length < bodyStart + contentLen) break;

        rawJson = buffer.toString('utf-8', bodyStart, bodyStart + contentLen);
        offset = bodyStart + contentLen;
      } else {
        const nlIdx = buffer.indexOf(0x0a, offset);
        if (nlIdx === -1) {
          if (buffer.length - offset > MAX_MESSAGE_BYTES) {
            buffer = EMPTY_BUF;
            offset = 0;
          }
          break;
        }
        rawJson = buffer.toString('utf-8', offset, nlIdx);
        offset = nlIdx + 1;
      }

      let parsedMsg;
      try {
        parsedMsg = JSON.parse(rawJson);
      } catch {
        continue;
      }
      inFlight++;
      handleJsonRpcMessage(parsedMsg)
        .catch(() => {})
        .finally(() => {
          if (--inFlight === 0 && stdinClosed) cleanupAndExit();
        });
    }

    if (offset >= buffer.length) {
      buffer = EMPTY_BUF;
    } else if (offset > 0) {
      buffer = Buffer.from(buffer.subarray(offset));
    }
  });

  process.stdin.on('end', onStdinEnd);
  process.stdin.on('close', onStdinEnd);
  process.stdin.on('error', cleanupAndExit);
  process.stdout.on('error', cleanupAndExit);
  process.on('SIGINT', cleanupAndExit);
  process.on('SIGTERM', cleanupAndExit);
  process.on('SIGHUP', cleanupAndExit);
}

async function runSelfTest() {
  const testRoom = `selftest_${process.pid}`;
  const { stateFile, lockFile } = getRoomPaths(testRoom);
  const check = (cond, label, data) => {
    if (!cond) throw new Error(`${label} failed${data !== undefined ? `: ${JSON.stringify(data)}` : ''}`);
  };
  const send = (agent, stance, message, extra = {}) =>
    handlePeerExchange({ room: testRoom, agent, stance, message, timeout_sec: 10, ...extra });
  const tempProjectDir = path.join(DATA_DIR, `selftest_proj_${process.pid}`);
  const tempSubDir = path.join(tempProjectDir, 'src', 'nested');
  let derivedProjectRoom = null;

  try {
    // 1. Reset room + verify async-first default (wait_for_reply defaults to false) + first-turn "agreed" downgrade + archive on reset
    check(handlePeerStatus({ room: testRoom, action: 'reset' }).status === 'reset_complete', 'Reset');
    const down = await send('antigravity', 'agreed', 'Premature agreed');
    check(down.status === 'sent' && down.stance === 'propose' && down.note, 'AsyncDefaultAndDowngrade', down);
    const inbox1 = handlePeerInbox({ room: testRoom, agent: 'claude' });
    check(
      inbox1.status === 'message_received' && inbox1.peer_message?.seq === 1,
      'PeerInboxConsume',
      inbox1
    );
    const inboxEmpty = handlePeerInbox({ room: testRoom, agent: 'claude' });
    check(inboxEmpty.status === 'empty' && inboxEmpty.unread_for_self === 0, 'PeerInboxEmpty', inboxEmpty);
    const arch = handlePeerStatus({ room: testRoom, action: 'reset' });
    check(arch.archived_previous_to && fs.existsSync(arch.archived_previous_to), 'Archive', arch);

    // 2. Opt-in live concurrent debate (wait_for_reply: true) (#1 propose -> #2 critique -> #3 critique -> #4 agreed)
    const claudeWait1 = handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 10 });
    const agyEx1 = send('antigravity', 'agreed', 'Plan v1: LRU + TTL 60s', {
      topic: 'Cache',
      wait_for_reply: true,
    });
    const cRecv1 = await claudeWait1;
    check(
      cRecv1.status === 'message_received' &&
        cRecv1.peer_message?.seq === 1 &&
        cRecv1.peer_message?.stance === 'propose' &&
        cRecv1.topic === 'Cache',
      'cRecv1',
      cRecv1
    );

    const claudeEx1 = send('claude', 'critique', 'Point 2 disagree: TTL 300s', { wait_for_reply: true });
    const aRecv1 = await agyEx1;
    check(
      aRecv1.status === 'message_received' && aRecv1.peer_message?.seq === 2 && Boolean(aRecv1.note),
      'aRecv1',
      aRecv1
    );

    const agyEx2 = send('antigravity', 'critique', 'Plan v2: TTL 300s + hook', { wait_for_reply: true });
    const cRecv2 = await claudeEx1;
    check(cRecv2.status === 'message_received' && cRecv2.peer_message?.seq === 3, 'cRecv2', cRecv2);

    const cAgree = await send('claude', 'agreed', '100% agreed with Plan v2', { wait_for_reply: true });
    const aConv = await agyEx2;
    check(cAgree.status === 'converged' && aConv.status === 'converged', 'Converge', { cAgree, aConv });

    // Idempotent post-convergence "agreed" does not append duplicate message
    const dupAgree = await send('antigravity', 'agreed', 'Redundant agreed after convergence');
    check(dupAgree.status === 'converged' && dupAgree.sent_seq === 4, 'IdempotentAgree', dupAgree);

    // 3. Unread inbox guard (multi-message batch #5+#6 and converged/agreed #7) + unilateral agreed downgrade
    await send('claude', 'critique', 'Extra check on memory cap (#5)');
    const selfAgreeDown = await send('claude', 'agreed', 'Unilateral self-agree (#6)');
    check(
      selfAgreeDown.status === 'sent' && selfAgreeDown.stance === 'critique' && Boolean(selfAgreeDown.note),
      'UnilateralAgreeDowngrade',
      selfAgreeDown
    );
    const guard1 = await send('antigravity', 'critique', 'Blind send');
    check(
      guard1.status === 'unread_inbox_first' &&
        guard1.peer_message?.seq === 6 &&
        guard1.earlier_unread?.length === 1 &&
        guard1.earlier_unread[0].seq === 5,
      'Guard1',
      guard1
    );

    const send7 = await send('antigravity', 'agreed', 'Agreed on memory cap (#7)');
    check(send7.status === 'converged' && send7.sent_seq === 7, 'Send7', send7);

    const guard2 = await send('claude', 'critique', 'Blind send before #7');
    check(
      guard2.status === 'unread_inbox_first' &&
        guard2.peer_message?.seq === 7 &&
        handlePeerStatus({ room: testRoom, agent: 'claude' }).presence.claude.startsWith('idle'),
      'Guard2',
      guard2
    );

    // 4. Async sessions stay intact over long idle gaps (no 30-min auto-wipe) + passive wait on new_session
    const passiveWait = handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 10 });
    await send('antigravity', 'propose', 'New topic plan (#1)', {
      new_session: true,
    });
    const passiveRecv = await passiveWait;
    check(
      passiveRecv.status === 'message_received' &&
        passiveRecv.peer_message?.seq === 1 &&
        passiveRecv.note === 'Peer started a new session.',
      'PassiveWaitNewSession',
      passiveRecv
    );

    await send('antigravity', 'propose', 'Long idle async plan (#1)', {
      new_session: true,
    });
    mutateRoomSync(testRoom, (s) => {
      s.updatedMs -= 48 * 60 * 60 * 1000;
      return {};
    });
    const senderIdleWait = await handlePeerWait({ room: testRoom, agent: 'antigravity', timeout_sec: 1 });
    check(senderIdleWait.status === 'waiting_heartbeat' && senderIdleWait.sent_seq === 1, 'SenderIdleWait', senderIdleWait);
    const idleRecv = handlePeerInbox({ room: testRoom, agent: 'claude' });
    check(idleRecv.status === 'message_received' && idleRecv.peer_message?.seq === 1, 'AsyncIdlePreserved', idleRecv);
    const wrongTurnWait = await handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 10 });
    check(
      wrongTurnWait.status === 'your_turn_to_reply' && wrongTurnWait.last_peer_seq === 1,
      'WrongTurnGuard',
      wrongTurnWait
    );

    // 5. Room reset while waiting in active session unlocks waiter with session_reset
    await send('claude', 'critique', 'Waiting for reply (#2)');
    const waitResetP = handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 10 });
    handlePeerStatus({ room: testRoom, action: 'reset' });
    const resetWake = await waitResetP;
    check(resetWake.status === 'session_reset', 'SessionResetWake', resetWake);

    // 5b. A reset still delivers what the peer had not read (#2 above), once
    const carried = handlePeerInbox({ room: testRoom, agent: 'antigravity' });
    check(
      carried.status === 'message_received' &&
        carried.peer_message?.seq === 2 &&
        Boolean(carried.peer_message.previous_session_id) &&
        handlePeerInbox({ room: testRoom, agent: 'antigravity' }).status === 'empty',
      'ResetCarriesUnread',
      carried
    );

    // 5c. Proposing a new topic right after an unread "agreed" keeps the agreement; new_session reads the inbox first
    await send('claude', 'propose', 'Plan T1', { topic: 'T1' });
    handlePeerInbox({ room: testRoom, agent: 'antigravity' });
    await send('antigravity', 'agreed', 'Agreed on T1');
    const nextTopic = await send('antigravity', 'propose', 'Plan T2', { topic: 'T2' });
    check(nextTopic.status === 'sent' && nextTopic.sent_seq === 1, 'NextTopicSent', nextTopic);
    const heldNewSession = await send('claude', 'propose', 'Plan T3', { topic: 'T3', new_session: true });
    check(
      heldNewSession.status === 'unread_inbox_first' &&
        heldNewSession.peer_message?.content === 'Plan T2' &&
        heldNewSession.earlier_unread?.length === 1 &&
        heldNewSession.earlier_unread[0].content === 'Agreed on T1' &&
        heldNewSession.earlier_unread[0].previous_topic === 'T1',
      'NewSessionReadsInboxFirst',
      heldNewSession
    );
    const sentNewSession = await send('claude', 'propose', 'Plan T3', { topic: 'T3', new_session: true });
    check(sentNewSession.status === 'sent' && sentNewSession.topic === 'T3', 'NewSessionSends', sentNewSession);

    // 5d. An archived "agreed" (#2) survives two resets, is delivered once, neither converges the new session nor hides
    // its #1, and old handoff notes stay in the file
    handlePeerInbox({ room: testRoom, agent: 'antigravity' });
    await send('antigravity', 'agreed', 'Agreed on T3');
    mutateRoomSync(testRoom, (s) => {
      s.handoffs = [{ task: 'Note from 2.x' }];
      return {};
    });
    handlePeerStatus({ room: testRoom, action: 'reset' });
    const secondReset = handlePeerStatus({ room: testRoom, action: 'reset' });
    const archivedAgreed = handlePeerInbox({ room: testRoom, agent: 'claude' });
    const afterArchived = await send('antigravity', 'agreed', 'Nothing here to agree to');
    const firstOfNew = handlePeerInbox({ room: testRoom, agent: 'claude' });
    check(
      secondReset.unread_carried_over?.claude === 1 &&
        archivedAgreed.status === 'message_received' &&
        archivedAgreed.peer_message?.seq === 2 &&
        archivedAgreed.peer_message.content === 'Agreed on T3' &&
        afterArchived.sent_seq === 1 &&
        firstOfNew.peer_message?.content === 'Nothing here to agree to' &&
        firstOfNew.earlier_unread === undefined &&
        readRoomStateRawSync(stateFile, testRoom).handoffs?.length === 1,
      'ArchivedAgreedAcrossResets',
      { secondReset, archivedAgreed, afterArchived, firstOfNew }
    );

    // 5e. That downgraded "agreed" is not a plan, and the export says there is none
    const expNoPlan = handlePeerExport({ room: testRoom, write: false });
    check(
      /no proposal or full_plan/.test(expNoPlan.note) && !expNoPlan.markdown.includes('## Agreed Plan'),
      'ExportWithoutPlan',
      expNoPlan
    );

    // 5f. A reset that cannot write its archive changes nothing
    const beforeFailedReset = fs.readFileSync(stateFile, 'utf-8');
    const blockedArchive = path.join(ARCHIVE_DIR, `${testRoom}-${afterArchived.session_id}.json`);
    fs.mkdirSync(blockedArchive);
    let resetRefused = false;
    try {
      handlePeerStatus({ room: testRoom, action: 'reset' });
    } catch (err) {
      resetRefused = /Could not archive/.test(err.message);
    }
    fs.rmdirSync(blockedArchive);
    check(
      resetRefused && fs.readFileSync(stateFile, 'utf-8') === beforeFailedReset,
      'FailedArchiveKeepsRoom'
    );
    handlePeerInbox({ room: testRoom, agent: 'antigravity' });
    handlePeerStatus({ room: testRoom, action: 'reset' });

    // 6. Cancellation safety (rpc_cancelled + superseded) + 1s heartbeat timeout + zero-write polling verification
    const supersededP = handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 10 });
    const cancelP = handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 10 }, 'req-99');
    const supRes = await supersededP;
    check(supRes.status === 'cancelled' && supRes.reason === 'superseded', 'Superseded', supRes);
    cancelWaitByRequestId('req-99');
    const cancelRes = await cancelP;
    check(
      cancelRes.status === 'cancelled' &&
        cancelRes.reason === 'rpc_cancelled' &&
        handlePeerStatus({ room: testRoom, agent: 'claude' }).presence.claude.startsWith('idle'),
      'Cancel',
      cancelRes
    );

    // First 1s wait transitions claude from idle -> waiting; second 1s wait must do 0 writes
    const hb1 = await handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 1 });
    check(hb1.status === 'waiting_heartbeat' && hb1.waited_sec === 1, 'Heartbeat1', hb1);
    const mtimeBefore = fs.statSync(stateFile).mtimeMs;
    const hb2 = await handlePeerWait({ room: testRoom, agent: 'claude', timeout_sec: 1 });
    const mutualWait = await handlePeerWait({ room: testRoom, agent: 'antigravity', timeout_sec: 10 });
    const mtimeAfter = fs.statSync(stateFile).mtimeMs;
    check(
      hb2.status === 'waiting_heartbeat' &&
        mutualWait.status === 'mutual_wait_prevented' &&
        mtimeAfter === mtimeBefore,
      'ZeroWriteAndMutualWaitGuard',
      { mtimeBefore, mtimeAfter, mutualWait }
    );

    // 6b. Dual standby background listeners + cross-process waitToken supersede without clobbering presence
    const claudeStandby = handlePeerWait({
      room: testRoom,
      agent: 'claude',
      timeout_sec: 10,
      standby: true,
    });
    const agyStandby = handlePeerWait({
      room: testRoom,
      agent: 'antigravity',
      timeout_sec: 10,
      standby: true,
    });
    const newCallerToken = nextWaitToken();
    mutateRoomSync(testRoom, (s) => {
      resetRoomStateInPlace(s, testRoom);
      const nowMs = Date.now();
      s.status = 'active';
      s.seq = 1;
      s.messages.push({
        seq: 1,
        from: 'claude',
        to: 'antigravity',
        stance: 'propose',
        content: 'Cross-process topic (#1)',
        timestamp: new Date(nowMs).toISOString(),
      });
      s.cursors.claude = 1;
      setPresence(
        s,
        'claude',
        'waiting',
        waitingDetail('antigravity', 1),
        nowMs,
        false,
        newCallerToken,
        false
      );
      return {};
    });
    const [claudeSup, agyWoken] = await Promise.all([claudeStandby, agyStandby]);
    const postStandbyState = readRoomStateRawSync(stateFile, testRoom);
    check(
      claudeSup.status === 'cancelled' &&
        claudeSup.reason === 'superseded' &&
        agyWoken.status === 'message_received' &&
        agyWoken.peer_message?.seq === 1 &&
        postStandbyState.presence.claude?.waitToken === newCallerToken,
      'StandbyAndCrossProcessSupersede',
      { claudeSup, agyWoken, claudePres: postStandbyState.presence.claude }
    );

    // 7. Corrupt JSON backup (moved once, not duplicated on subsequent status reads) & recovery
    fs.writeFileSync(stateFile, '{corrupt json', 'utf-8');
    const rec = handlePeerStatus({ room: testRoom, action: 'status' });
    const corruptBackups = fs
      .readdirSync(ARCHIVE_DIR)
      .filter((f) => f.startsWith(`corrupt-${testRoom}-`));
    check(
      rec.status === 'ok' &&
        rec.seq === 0 &&
        corruptBackups.length === 1 &&
        !fs.existsSync(stateFile),
      'CorruptRecovery',
      { rec, corruptBackups }
    );

    // 8. Project-scoped room derivation (git root walk-up, linked worktrees) + list_rooms + peer_export
    fs.mkdirSync(path.join(tempProjectDir, '.git'), { recursive: true });
    fs.mkdirSync(tempSubDir, { recursive: true });
    const roomFromRoot = deriveRoomFromProjectPath(tempProjectDir);
    const roomFromSub = deriveRoomFromProjectPath(tempSubDir);
    derivedProjectRoom = roomFromRoot;
    check(roomFromRoot === roomFromSub && roomFromRoot.includes('selftest_proj_'), 'GitRootRoomDerivation', {
      roomFromRoot,
      roomFromSub,
    });

    // A linked worktree shares the main repo's room, with an absolute or a relative gitdir; a submodule keeps its own
    const worktreeDir = path.join(tempProjectDir, '.claude', 'worktrees', 'wt');
    const worktreeGitDir = path.join(tempProjectDir, '.git', 'worktrees', 'wt').replaceAll('\\', '/');
    const submoduleDir = path.join(tempProjectDir, 'vendor', 'sub');
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.mkdirSync(submoduleDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, '.git'), `gitdir: ${worktreeGitDir}\n`);
    const roomFromWorktree = deriveRoomFromProjectPath(worktreeDir);
    fs.writeFileSync(path.join(worktreeDir, '.git'), 'gitdir: ../../../.git/worktrees/wt\n');
    const roomFromRelativeWorktree = deriveRoomFromProjectPath(worktreeDir);
    fs.writeFileSync(path.join(submoduleDir, '.git'), 'gitdir: ../../.git/modules/sub\n');
    check(
      roomFromWorktree === roomFromRoot &&
        roomFromRelativeWorktree === roomFromRoot &&
        deriveRoomFromProjectPath(submoduleDir) !== roomFromRoot,
      'WorktreeRoomDerivation',
      { roomFromRoot, roomFromWorktree, roomFromRelativeWorktree }
    );

    // Opened from the worktree: the room must still remember the main checkout (ExportFromWorktree below)
    const projPost = await handlePeerExchange({
      project_path: worktreeDir,
      agent: 'antigravity',
      stance: 'propose',
      topic: 'Export Test Plan',
      message: '1. Build API\n2. Add tests',
    });
    check(projPost.status === 'sent' && projPost.room === roomFromRoot, 'ProjectPost', projPost);

    const projInbox = handlePeerInbox({ project_path: tempSubDir, agent: 'claude' });
    check(projInbox.status === 'message_received' && projInbox.room === roomFromRoot, 'ProjectSubdirInbox', projInbox);

    const projAgree = await handlePeerExchange({
      project_path: tempSubDir,
      agent: 'claude',
      stance: 'agreed',
      message: 'Looks great, ready to build.',
    });
    check(projAgree.status === 'converged', 'ProjectConverge', projAgree);

    const listed = handlePeerStatus({ agent: 'antigravity', action: 'list_rooms' });
    check(
      listed.rooms.some((r) => r.room === roomFromRoot && r.room_status === 'converged'),
      'ListRooms',
      listed
    );

    // Export writes the file, returns no text, and won't replace a file unasked
    const planPath = path.join(tempProjectDir, 'PLAN.md');
    const expPlan = handlePeerExport({ project_path: tempProjectDir });
    check(
      expPlan.status === 'exported' &&
        expPlan.markdown === undefined &&
        fs.readFileSync(planPath, 'utf-8').includes('## Agreed Plan'),
      'ExportPlan',
      expPlan
    );
    fs.writeFileSync(planPath, 'Hand-written plan');
    let refusedOverwrite = false;
    try {
      handlePeerExport({ project_path: tempProjectDir });
    } catch {
      refusedOverwrite = fs.readFileSync(planPath, 'utf-8') === 'Hand-written plan';
    }
    handlePeerExport({ project_path: tempProjectDir, overwrite: true });
    check(
      refusedOverwrite && fs.readFileSync(planPath, 'utf-8').includes('1. Build API'),
      'ExportOverwriteGuard'
    );

    // From a worktree it writes into that worktree, while the room remembers the main checkout
    const expWorktree = handlePeerExport({ project_path: worktreeDir, mode: 'full' });
    check(
      expWorktree.written_path === path.join(worktreeDir, 'PLAN.md') &&
        fs.readFileSync(expWorktree.written_path, 'utf-8').includes('## Discussion & Critique History') &&
        handlePeerStatus({ project_path: worktreeDir }).project_path === tempProjectDir,
      'ExportFromWorktree',
      expWorktree
    );

    // Converging on a critique exports the plan, not the critique, and says what is missing from it
    const proj = { project_path: tempProjectDir, write: false };
    await handlePeerExchange({ ...proj, agent: 'claude', stance: 'critique', message: 'Point 2: use Vitest' });
    handlePeerInbox({ ...proj, agent: 'antigravity' });
    await handlePeerExchange({ ...proj, agent: 'antigravity', stance: 'agreed', message: 'Yes, Vitest' });
    const expAfterCritique = handlePeerExport(proj);
    check(
      expAfterCritique.plan_message.seq === 1 &&
        expAfterCritique.not_merged_seqs?.join() === '3' &&
        Boolean(expAfterCritique.note) &&
        expAfterCritique.markdown.includes('1. Build API') &&
        !expAfterCritique.markdown.includes('## Agreed Plan'),
      'ExportPicksPlanNotCritique',
      expAfterCritique
    );
    check(handlePeerExport({ ...proj, plan_seq: 3 }).plan_message.seq === 3, 'ExportPlanSeq');

    // A critique that restates the whole plan counts once it is marked full_plan
    handlePeerInbox({ ...proj, agent: 'claude' });
    await handlePeerExchange({
      ...proj,
      agent: 'claude',
      stance: 'critique',
      full_plan: true,
      message: `Whole plan v2 ${'x'.repeat(STATUS_PREVIEW_CHARS)}`,
    });
    const expFullPlan = handlePeerExport(proj);
    check(
      expFullPlan.plan_message.seq === 5 && expFullPlan.not_merged_seqs === undefined,
      'ExportFullPlanFlag',
      expFullPlan
    );

    // 9. Status shows recent messages, long ones cut; seq returns one in full
    const statusTail = handlePeerStatus(proj);
    const statusOne = handlePeerStatus({ ...proj, seq: 5 });
    check(
      statusTail.messages.map((m) => m.seq).join() === '3,4,5' &&
        statusTail.messages_not_shown === 2 &&
        statusTail.messages[2].content.length === STATUS_PREVIEW_CHARS &&
        statusOne.message.content.length === statusTail.messages[2].cut_from_chars &&
        handlePeerStatus({ ...proj, tail: 0 }).messages.length === 0,
      'StatusTail',
      statusTail
    );

    // Verify non-Markdown write refusal
    let rejectedNonMd = false;
    try {
      handlePeerExport({ project_path: tempProjectDir, output_path: 'server.js' });
    } catch {
      rejectedNonMd = true;
    }
    check(rejectedNonMd, 'PeerExportMdGuardrail');

    // 10. A lock another live process holds is never taken, however old: we throw and leave it. Once it exits, we take it
    const errorOf = (fn) => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      return null;
    };
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const holderExit = new Promise((resolve) => holder.once('exit', resolve));
    const holderToken = `${holder.pid}:1`;
    try {
      fs.writeFileSync(lockFile, holderToken);
      const longAgo = new Date(Date.now() - 60_000);
      fs.utimesSync(lockFile, longAgo, longAgo);
      const startMs = Date.now();
      const lockErr = errorOf(() => acquireLockSync(lockFile));
      const waitedMs = Date.now() - startMs;
      check(
        /Could not lock/.test(lockErr?.message) &&
          waitedMs >= 4900 &&
          fs.readFileSync(lockFile, 'utf-8') === holderToken,
        'LiveLockKept',
        { error: lockErr?.message, waitedMs }
      );
    } finally {
      holder.kill();
      await holderExit;
    }
    const takenToken = acquireLockSync(lockFile);
    check(fs.readFileSync(lockFile, 'utf-8') === takenToken, 'DeadLockTakenOver');
    releaseLockSync(lockFile, takenToken);

    // 11. A room file that is only briefly unreadable is neither reset nor archived
    await send('claude', 'propose', 'Must survive a locked file');
    const roomBefore = fs.readFileSync(stateFile, 'utf-8');
    const archiveBefore = fs.readdirSync(ARCHIVE_DIR).join();
    const realReadFileSync = fs.readFileSync;
    let readErr;
    let sendErr;
    fs.readFileSync = (file, ...rest) => {
      if (file === stateFile) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return realReadFileSync(file, ...rest);
    };
    try {
      readErr = errorOf(() => readRoomStateRawSync(stateFile, testRoom));
      sendErr = errorOf(() => mutateRoomSync(testRoom, () => ({})));
    } finally {
      fs.readFileSync = realReadFileSync;
    }
    check(
      readErr?.code === 'EBUSY' &&
        sendErr?.code === 'EBUSY' &&
        fs.readFileSync(stateFile, 'utf-8') === roomBefore &&
        fs.readdirSync(ARCHIVE_DIR).join() === archiveBefore &&
        !fs.existsSync(lockFile),
      'TransientReadKeepsRoom',
      { readErr: readErr?.message, sendErr: sendErr?.message }
    );

    // 12. Export writes only inside the project or EXPORT_ROOT, by the resolved path
    const outsideDir = `${tempProjectDir}-outside`;
    for (const output_path of [
      path.join(outsideDir, 'PLAN.md'),
      path.join('..', path.basename(outsideDir), 'PLAN.md'),
      `${tempProjectDir}${path.sep}..${path.sep}${path.basename(outsideDir)}${path.sep}PLAN.md`,
    ]) {
      const outsideErr = errorOf(() => handlePeerExport({ project_path: tempProjectDir, output_path }));
      check(
        /Refusing to write/.test(outsideErr?.message) && !fs.existsSync(outsideDir),
        'ExportOutsideRefused',
        { output_path, error: outsideErr?.message }
      );
    }
    const expInside = handlePeerExport({
      project_path: tempProjectDir,
      output_path: path.join(tempSubDir, '..', '..plan.md'),
    });
    check(
      fs.existsSync(expInside.written_path) &&
        isInsideDir(EXPORT_ROOT, path.join(EXPORT_ROOT, 'reviews', 'plan.md')) &&
        !isInsideDir(EXPORT_ROOT, `${EXPORT_ROOT}-other${path.sep}plan.md`),
      'ExportInsideAllowed',
      expInside
    );

    console.log(
      JSON.stringify(
        {
          selftest: 'PASSED',
          async_default_and_inbox_verified: true,
          convergence_verified: true,
          idempotent_agreed_verified: true,
          unread_inbox_guard_verified: true,
          async_idle_preservation_verified: true,
          session_reset_wake_verified: true,
          cancel_safety_verified: true,
          no_op_wait_zero_writes_verified: true,
          wrong_turn_and_mutual_wait_guards_verified: true,
          standby_and_cross_process_supersede_verified: true,
          corrupt_recovery_verified: true,
          unread_carry_over_and_failed_archive_verified: true,
          project_and_worktree_rooms_verified: true,
          export_and_status_verified: true,
          live_lock_kept_verified: true,
          transient_read_keeps_room_verified: true,
          export_confinement_verified: true,
        },
        null,
        2
      )
    );
  } finally {
    try {
      if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
      if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
      if (derivedProjectRoom) {
        const dp = getRoomPaths(derivedProjectRoom);
        if (fs.existsSync(dp.stateFile)) fs.unlinkSync(dp.stateFile);
        if (fs.existsSync(dp.lockFile)) fs.unlinkSync(dp.lockFile);
      }
      if (fs.existsSync(tempProjectDir)) {
        fs.rmSync(tempProjectDir, { recursive: true, force: true });
      }
      if (fs.existsSync(ARCHIVE_DIR)) {
        for (const f of fs.readdirSync(ARCHIVE_DIR)) {
          if (
            f.startsWith(`${testRoom}-`) ||
            f.startsWith(`corrupt-${testRoom}-`) ||
            (derivedProjectRoom && f.startsWith(`${derivedProjectRoom}-`))
          ) {
            fs.unlinkSync(path.join(ARCHIVE_DIR, f));
          }
        }
      }
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
    } catch {}
  }
}

async function runCliMode() {
  if (cliOpts.cliMode === 'help') {
    console.log(
      [
        'Usage: node server.cjs [options]',
        '',
        'MCP Stdio Mode (default):',
        '  node server.cjs --agent antigravity [--room default | --project <path>]',
        '  node server.cjs --agent claude [--room default | --project <path>]',
        '',
        'CLI Diagnostics Mode:',
        '  node server.cjs --rooms',
        '  node server.cjs --status [--room default | --project <path>]',
        '  node server.cjs --reset [--room default | --project <path>]',
        '  node server.cjs --selftest',
        '  node server.cjs --help',
        '',
        'Environment Variables:',
        '  AGENT_BRIDGE_DATA_DIR   Override room state directory (default: ./data)',
        '  AGENT_BRIDGE_ROLE       Default agent identity (antigravity | claude)',
      ].join('\n')
    );
    return;
  }

  if (cliOpts.cliMode === 'selftest') {
    await runSelfTest();
    return;
  }

  if (cliOpts.cliMode === 'rooms') {
    console.log(JSON.stringify(handlePeerStatus({ action: 'list_rooms' }), null, 2));
    return;
  }

  if (cliOpts.cliMode === 'status' || cliOpts.cliMode === 'reset') {
    console.log(
      JSON.stringify(
        handlePeerStatus({
          room: cliOpts.room,
          project_path: cliOpts.projectPath,
          action: cliOpts.cliMode,
        }),
        null,
        2
      )
    );
  }
}

module.exports = {
  readJsonSafe,
  writeJsonAtomic,
};

if (require.main === module) {
  if (cliOpts.cliMode) {
    runCliMode().catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
  } else {
    startMcpStdioServer();
  }
}
