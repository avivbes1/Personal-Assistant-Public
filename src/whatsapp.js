/**
 * whatsapp.js â€" WhatsApp client using whatsapp-web.js with LocalAuth.
 * Monitors specified groups and handles incoming messages.
 */

// Baileys adapter (replaces whatsapp-web.js)
const { BaileysClient, stanzaIdOf } = require('./baileys-client');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const logger = require('./logger');
const { recordMessagePersisted, getMessagesPersisted5Min } = require('./message-counter');

// Safe _serialized accessor (WhatsApp Web renamed _serialized to $1 in some builds)
function _ser(obj) {
  if (!obj) return undefined;
  return obj._serialized || obj['$1'] || (typeof obj.toString === 'function' ? obj.toString() : undefined);
}
// ── Group-context question templates (H3 / ISSUE-023) ──────────────────────────
// The name is wrapped in a machine-readable delimiter ⟦name⟧ so the reply handler
// can recover the *exact* group name from the quoted question body when the
// msg-id / stanza-id lookup misses. Previously four divergent templates were
// matched by two brittle regexes; only one of the four actually worked.
const GROUP_NAME_DELIM = /⟦([^⟧]+)⟧/;
function buildGroupQuestion(name) {
  return `🆕 נוספתי לקבוצה חדשה: ⟦${name}⟧\nלמי הקבוצה קשורה? מעוניינים במעקב? (ענו בתגובה להודעה זו)`;
}
function buildGroupContextQuestion(name) {
  return `❓ אני עוקב אחרי הקבוצה ⟦${name}⟧ אבל אין לי הקשר עליה.\nלמי מהמשפחה היא קשורה? לאיזה ילד/פעילות? (ענו בתגובה)`;
}

// H2: alert Aviv by DM when a master-group quoted reply matches no handler.
// Rate-limited to once per hour (same pattern as agent.js alertCreditExhausted).
let _unmatchedReplyAlertAt = 0;
async function alertUnmatchedReply() {
  // H2: Previously DMed Aviv on unmatched quoted replies, but the message was
  // cryptic and not actionable. Now just log — the warn log at the call-site
  // already captures the details for debugging.
  return;
}

const { saveMessage, saveNotice, saveEvent, saveActionItem, saveClarification, saveGroup, setGroupRelatedTo, setGroupDescription, setGroupMonitoring, getGroup, getMonitoredGroupsWithoutDescription, getAllPendingGroupQuestions, savePendingGroupQuestion, getPendingGroupQuestion, getPendingGroupQuestionByStanza, deletePendingGroupQuestion, isMessageProcessed, markMsgProcessed, getDB, addToConversationHistory, getConversationHistory, setPendingAction, getPendingAction, clearPendingAction, cancelRemindersForEvent, cancelFollowUpsForEvent, saveBotTask, getPendingBotTasks, claimBotTask, cancelRecurringGroup, isRecurringGroupActive, saveCapabilityRequest, getPendingCapabilityRequests, getRecentGroupMessages, markMessageTerminal, updateMessageMedia, setMediaStatus, updateMessageBodyByStanza, saveFeedback, getSentMessageByStanzaId } = require('./db');
const { archiveMedia } = require('./media-archive');
const { resolveMembersInText } = require('./family-profiles');
const { validateOutgoing, repairMessage } = require('./validate-outgoing');
const { extractFromText, detectMissingParams, buildClarificationQuestion, resolvePartialEvent } = require('./parser');
const { processMediaMessage, extractFromUrl, isSchoolGroup } = require('./media-parser');
const { addEvent, addSharedEvent, searchCalendarEvents, updateCalendarEvent, deleteCalendarEvent, CALENDAR_SOURCE_USER } = require('./calendar');
const { scheduleRemindersForEvent, scheduleFollowUpForEvent } = require('./scheduler');
const { answerQuery } = require('./query');
const { handleMessage, handleGroupEvent } = require('./agent');
const { getFollowUpByBotMsgId, getFollowUpByStanzaId, updateFollowUpStatus, dismissThread, getMostRecentDeliveredThread } = require('./db');
// Requiring voice-server starts the HTTP health/voice server immediately (on
// module load), before WhatsApp connects — so /health is reachable during
// startup. setClient() wires in the real client once ready.
const { setClient: setVoiceServerClient, addInitError } = require('./voice-server');

// ── DM History Logger —————————————————————————————————————————————
// Logs all DMs (inbound + outbound) to a rolling JSONL file.
// Used by /chat-history when fetchMessages() fails due to Puppeteer issues.
const _fs = require('fs');
const DM_HISTORY_PATH = require('path').join(__dirname, '../data/dm-history.jsonl');
const DM_HISTORY_MAX_LINES = 500;

function appendDMHistory(entry) {
  try {
    const line = JSON.stringify({ ...entry, logged: Date.now() }) + '\n';
    _fs.appendFileSync(DM_HISTORY_PATH, line, 'utf8');
    // Trim to last MAX_LINES entries
    try {
      const content = _fs.readFileSync(DM_HISTORY_PATH, 'utf8');
      const lines = content.split('\n').filter(Boolean);
      if (lines.length > DM_HISTORY_MAX_LINES) {
        _fs.writeFileSync(DM_HISTORY_PATH, lines.slice(-DM_HISTORY_MAX_LINES).join('\n') + '\n', 'utf8');
      }
    } catch (_) {}
  } catch (e) {
    logger.error({ component: 'DMHistory', err: e.message }, 'append failed');
  }
}

module.exports._appendDMHistory = appendDMHistory; // exposed for voice-server
// Immediately export so voice-server can call it before module.exports is set
if (!global._appendDMHistory) global._appendDMHistory = appendDMHistory;

// ── F33: quoted-reply context extraction ────────────────────────────────────
// Build a JSON snapshot of the message a reply is quoting, from the raw Baileys
// contextInfo (msg._contextInfo). Captured synchronously at save time so the
// bridge envelope can show Instinct the thread a forward is answering. Returns
// null when the message isn't a reply (or has no contextInfo). is_from_bot is
// left null here — resolving it needs the async getQuotedMessage() path, too
// expensive on the hot save path.
function extractQuotedContext(msg) {
  try {
    if (!msg || !msg.hasQuotedMsg || !msg._contextInfo) return null;
    const ci = msg._contextInfo;
    const quoted = ci.quotedMessage || {};

    // participant_phone: strip @c.us/@lid and keep digits. An @lid can't be
    // resolved to a phone synchronously, so leave it null in that case.
    let participantPhone = null;
    if (ci.participant && typeof ci.participant === 'string') {
      if (!ci.participant.includes('@lid')) {
        const bare = ci.participant.split('@')[0] || '';
        const digits = bare.replace(/\D/g, '');
        participantPhone = digits || null;
      }
    }

    // body_preview: first 200 chars of the quoted message text, trying the
    // common text-bearing shapes in order.
    const rawText =
      quoted.conversation ||
      (quoted.extendedTextMessage && quoted.extendedTextMessage.text) ||
      (quoted.imageMessage && quoted.imageMessage.caption) ||
      (quoted.videoMessage && quoted.videoMessage.caption) ||
      (quoted.documentMessage && quoted.documentMessage.caption) ||
      '';
    const bodyPreview = rawText ? String(rawText).slice(0, 200) : null;

    // media_type: which media key the quoted message carries (null for text).
    let mediaType = null;
    if (quoted.imageMessage) mediaType = 'image';
    else if (quoted.videoMessage) mediaType = 'video';
    else if (quoted.documentMessage) mediaType = 'document';
    else if (quoted.audioMessage) mediaType = 'audio';
    else if (quoted.stickerMessage) mediaType = 'sticker';

    return JSON.stringify({
      stanza_id: ci.stanzaId || null,
      participant: ci.participant || null,
      participant_phone: participantPhone,
      body_preview: bodyPreview,
      media_type: mediaType,
      is_from_bot: null,
    });
  } catch (_) {
    return null;
  }
}

let client = null;
let masterGroupId = null;
let _backlogCutoffMs = 0; // messages older than this timestamp are considered backlog (set on reconnect)
const isBacklogMessage = (timestampMs) => timestampMs < _backlogCutoffMs;

// Reconnection loop protection (module-level so it persists across reinitialization)
let _readyFailureCount = 0;
let _lastActivityMs = Date.now();
const MAX_READY_FAILURES = 5;

// ISSUE-021: Disconnect / reconnect tracking (module-level so it survives re-init)
let _lastDisconnectMs = 0;      // set when disconnected event fires
let _disconnectedSinceMs = 0;  // non-zero while bot is offline
let _reconnectAttempts = 0;
let _reconnectTimer = null;     // active reconnect setTimeout
let _watchdogStarted = false;   // prevent duplicate watchdog intervals
// I2: true while a QR is being shown and no session is established. Set in the
// 'qr' handler, cleared on 'ready'. Drives whatsapp_state = 'awaiting_qr'.
let _awaitingQr = false;
// I2: guard so a session-invalidated DM fires once per invalidation, not on
// every QR refresh (the 'qr' event re-fires every ~20s until scanned).
let _qrInvalidationAlerted = false;
const MAX_RECONNECT_ATTEMPTS = 10;
const RECONNECT_BASE_DELAY_MS = 30_000; // 30s initial delay
const getHealthState = () => {
  let watchdogState = null;
  try { watchdogState = require('./watchdog').getState(); } catch (_) {}

  // I2: whatsapp_connected must reflect real liveness, not just "a client object
  // exists" (client.info is always populated once constructed). client.isReady is
  // a getter returning a boolean on BaileysClient; if a client shape without it is
  // ever used, `undefined` falls back to "ready". Derivation lives in the pure,
  // unit-tested whatsapp-state module.
  const rawReady = client ? client.isReady : undefined;
  const isReady = !!(client && client.info) && (rawReady === undefined ? true : !!rawReady);
  const { whatsapp_connected, whatsapp_state } = require('./whatsapp-state').deriveConnectionState({
    hasClient: !!(client && client.info),
    isReady,
    awaitingQr: _awaitingQr,
    watchdogState,
  });

  return {
    whatsapp_connected,
    whatsapp_state,
    last_activity_ms: _lastActivityMs,
    ready_failure_count: _readyFailureCount,
    uptime_s: Math.round(process.uptime()),
    watchdog: watchdogState,
  };
};

// Rolling conversation history for master group (last 20 messages — in-memory fallback)

const masterGroupHistory = []; // { role: 'user'|'assistant', content: string }

// ── Babysitter Booking microservice integration ──────────────────────────────
const { getBabysitterPhones, resolveJids: resolveJidsForBabysitters, getPhoneByJid, setWaClient: setBabysitterWaClient, checkOnboarding: checkBabysitterOnboarding, handleOnboardingReply } = require('./babysitter-onboarding');
const BOOKING_SECRET = process.env.SHARED_SECRET || '';

async function forwardToBabysitterService(from_phone, body, ts) {
  const http = require('http');
  const payload = JSON.stringify({ from_phone, body, ts });
  return new Promise((resolve) => {
    const req = http.request({ hostname: 'localhost', port: 3002, path: '/inbound',
      method: 'POST', headers: { 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload), 'x-shared-token': BOOKING_SECRET } }, (res) => {
      res.resume(); resolve();
    });
    req.on('error', resolve);
    req.setTimeout(5000, () => { req.destroy(); resolve(); });
    req.write(payload); req.end();
  });
}

const MAX_HISTORY = 20;

function addToHistory(role, content, userId = null) {
  masterGroupHistory.push({ role, content, timestamp: Date.now() });
  if (masterGroupHistory.length > MAX_HISTORY) masterGroupHistory.shift();
  // Phase 2: also persist to DB when flag enabled
  if (config.FEATURE_CONVERSATION_HISTORY && userId) {
    try { addToConversationHistory(userId, role, content); } catch (_) {}
  }
}

/** Get history — DB-backed when flag on, in-memory otherwise. */
function getHistory(userId = null, limit = 10) {
  if (config.FEATURE_CONVERSATION_HISTORY && userId) {
    try {
      return getConversationHistory(userId, limit).map(r => ({ role: r.role, content: r.content }));
    } catch (_) {}
  }
  return masterGroupHistory.slice(-limit);
}

// processedMessageIds persisted to DB — no in-memory Set needed

// Phase 3: confirmation approval / rejection patterns
const APPROVE_REGEX = /^(\u2705|כן|אישור|בסדר|אשר|אוקי|ok|yes|approved|👍)$/i;
const REJECT_REGEX  = /^(\u274c|לא|בטל|עזוב|ביטול|cancel|no|נהי)$/i;

/** Format a human-readable date/time string from ISO or date-only */
function formatEventDateTime(start_time) {
  if (!start_time) return '';
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(start_time.trim()) || start_time.includes('T00:00:00');
  if (isDateOnly) {
    return new Date(start_time).toLocaleDateString('he-IL', { timeZone: config.TIMEZONE, day: 'numeric', month: 'numeric', year: 'numeric' });
  }
  return new Date(start_time).toLocaleString('he-IL', { timeZone: config.TIMEZONE, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Build a Hebrew confirmation prompt for ADD_EVENT */
function buildEventConfirmationText(events) {
  const lines = events.map(e => {
    const dt = formatEventDateTime(e.start_time);
    const who = e.calendar_owner === 'aviv' ? ' (אביב בלבד)' : e.calendar_owner === 'liat' ? ' (ליאת בלבד)' : '';
    return `• ${e.title}${dt ? ` – ${dt}` : ''}${who}`;
  });
  return `להוסיף ליומן?\n${lines.join('\n')}\n\n✅ אישור | ❌ ביטול`;
}

/** Build a Hebrew confirmation prompt for ADD_TASK */
function buildTaskConfirmationText(actionItems) {
  const lines = actionItems.map(item => {
    const due = item.due_date ? ` (עד ${item.due_date.substring(0, 10)})` : '';
    return `• ${item.description.split('\n')[0].trim().substring(0, 80)}${due}`;
  });
  return `לרשום משימה?\n${lines.join('\n')}\n\n✅ אישור | ❌ ביטול`;
}

/** Execute a stored pending action after user confirmation */
async function executePendingAction(pending, userId, senderName) {
  const { action_type, params } = pending;
  try {
    if (action_type === 'ADD_EVENT') {
      const { events } = params;
      const confirmLines = [];
      for (const event of events) {
        const owner = event.calendar_owner || 'both';
        try {
          // P-015 / H1: user-confirmed add — sanctioned but ungrounded in a notice.
          const gcalEvent = await addSharedEvent(event, owner, CALENDAR_SOURCE_USER);
          if (gcalEvent) { scheduleRemindersForEvent(gcalEvent, owner); scheduleFollowUpForEvent(gcalEvent, owner); }
        } catch (e) {
          logger.error({ component: 'Confirm', err: e.message }, 'addSharedEvent error');
        }
        const dt = formatEventDateTime(event.start_time);
        confirmLines.push(`• ${event.title}${dt ? ` – ${dt}` : ''}`);
      }
      const msg = `✅ הוספתי ליומן!\n${confirmLines.join('\n')}`;
      await sendToMasterGroup(msg);
      addToHistory('assistant', msg, userId);

    } else if (action_type === 'ADD_TASK') {
      const { actionItems, body: taskBody, senderName: sender } = params;
      const msgId = saveMessage({ group_id: masterGroupId, sender: sender || senderName, body: taskBody || '', timestamp: Date.now() });
      recordMessagePersisted();
      const lines = [];
      for (const item of actionItems) {
        saveActionItem({ message_id: msgId, description: item.description, due_date: item.due_date });
        lines.push(`• ${item.description.split('\n')[0].trim().substring(0, 80)}`);
      }
      const msg = `✅ רשמתי!\n${lines.join('\n')}`;
      await sendToMasterGroup(msg);
      addToHistory('assistant', msg, userId);

    } else if (action_type === 'CAPABILITY_APPROVE') {
      const { title, description } = params;
      const id = saveCapabilityRequest({ title, description });
      const msg = `✅ שמרתי את הבקשה (#${id}):\n*${title}*\n\nאעדכן אותך כשזה יהיה מוכן 🛠️`;
      await sendToMasterGroup(msg);
      addToHistory('assistant', msg, userId);
      // Notify developer (Aviv) on his personal number that a new capability was requested
      try {
        await client.sendMessage(`${config.AVIV_PHONE}@c.us`,
          `🛠️ בקשת יכולת חדשה לטודט:\n*${title}*\n${description}\n\n(בקשה #${id} — נשמרה ב-DB)`
        );
      } catch (_) {}

    } else if (action_type === 'CANCEL_RECURRING') {
      const { group_key, description } = params;
      const cancelled = cancelRecurringGroup(group_key);
      const msg = cancelled > 0
        ? `✅ הפסקתי לבדוק — "${(description || '').substring(0, 60)}"`
        : `אין בדיקות פעילות לביטול.`;
      await sendToMasterGroup(msg);
      addToHistory('assistant', msg, userId);

    } else if (action_type === 'CAPABILITY_CLARIFY') {
      // This shouldn't be "executed" as an approval — it's a mid-clarification step
      // When user replies, it goes through the normal query flow with conversation history
      logger.info({ component: 'Confirm' }, 'CAPABILITY_CLARIFY resolved via normal query path');

    } else {
      logger.warn({ component: 'Confirm', action_type }, 'Unknown pending action type');
    }
  } catch (e) {
    logger.error({ component: 'Confirm', err: e.message }, 'executePendingAction error');
    await sendToMasterGroup('הייתה שגיאה בביצוע הפעולה — נסו שוב.');
  }
}

/**
 * Map of bot question msg ID â†' group ID for pending "new group" questions sent to master group.
 */
const pendingGroupQuestions = new Map();

// Restore persistent pending group questions from DB on startup
/**
 * Compute the next Unix timestamp for a given time-of-day (HH:MM) in Israel timezone.
 * If that time has already passed today, returns tomorrow at that time.
 */
function nextOccurrenceOf(timeOfDay) {
  const tz = config.TIMEZONE || 'Asia/Jerusalem';
  const now = new Date();
  const [hh, mm] = (timeOfDay || '20:00').split(':').map(Number);
  // Build today at the target time in Israel TZ
  const todayStr = now.toLocaleDateString('en-CA', { timeZone: tz }); // YYYY-MM-DD
  const candidate = new Date(`${todayStr}T${String(hh).padStart(2,'0')}:${String(mm).padStart(2,'0')}:00`);
  // Adjust for TZ offset: candidate's fields are Israel wall-clock but were
  // parsed as host-local, so shift by Israel's UTC offset to land on the real instant.
  const tzOffset = require('./timeUtils').israelOffsetMs(candidate);
  const adjusted = new Date(candidate.getTime() - tzOffset);
  if (adjusted.getTime() <= now.getTime()) {
    // Already passed today — schedule for tomorrow
    adjusted.setDate(adjusted.getDate() + 1);
  }
  return adjusted.getTime();
}

/**
 * Schedule a single recurring bot task occurrence.
 * When it fires, if still active, reschedules the next occurrence.
 */
function scheduleRecurringTask(task) {
  const { id, check_in_message, interval_ms, time_of_day, stop_on_confirm, group_key } = task;
  const delayMs = Math.max(0, task.run_at - Date.now());

  setTimeout(async () => {
    if (!claimBotTask(id)) return; // already done/cancelled

    // Send the check-in message
    await sendToMasterGroup(check_in_message);
    logger.info({ component: 'BotTask', group_key }, 'Recurring fired: %s', check_in_message.substring(0, 60));

    // If stop_on_confirm, don't auto-reschedule — user must reply to stop it,
    // but we reschedule the next occurrence now (it will be cancelled if user confirms)
    if (group_key && isRecurringGroupActive(group_key)) {
      const nextRunAt = time_of_day
        ? nextOccurrenceOf(time_of_day) + (86400000) // next day at same time
        : Date.now() + interval_ms;
      const nextId = saveBotTask({
        description: task.description,
        check_in_message,
        run_at: nextRunAt,
        recurring: 1,
        interval_ms,
        time_of_day,
        stop_on_confirm,
        group_key,
      });
      scheduleRecurringTask({ ...task, id: nextId, run_at: nextRunAt });
    }
  }, delayMs);
}

function loadPendingGroupQuestionsFromDB() {
  const rows = getAllPendingGroupQuestions();
  for (const row of rows) {
    pendingGroupQuestions.set(row.msg_id, row.group_id);
  }
  if (rows.length > 0) logger.info({ component: 'WhatsApp', count: rows.length }, 'Restored pending group questions from DB');
}

/**
 * Load monitored groups and master group from config/groups.json - cached
 */
let _groupsConfigCache = null;
const _groupsConfigPath = path.join(__dirname, '..', 'config', 'groups.json');
try { fs.watch(_groupsConfigPath, () => { _groupsConfigCache = null; }); } catch (_) {}

function loadGroupsConfig() {
  if (!_groupsConfigCache) {
    try {
      _groupsConfigCache = JSON.parse(fs.readFileSync(_groupsConfigPath, 'utf8'));
    } catch (err) {
      logger.warn({ component: 'WhatsApp', err: err.message }, 'Could not load groups.json');
      return { monitored: [], master: '' };
    }
  }
  return _groupsConfigCache;
}

/**
 * Resolve the chat ID for the master group by name.
 */
async function resolveMasterGroup() {
  // Fast path: JID already known from env — skip getChats() entirely
  if (config.MASTER_GROUP_JID) {
    masterGroupId = config.MASTER_GROUP_JID;
    logger.info({ component: 'WhatsApp', masterGroupId }, 'Master group resolved from config JID');
    return;
  }

  const groupsConfig = loadGroupsConfig();
  const masterName = groupsConfig.master || config.MASTER_GROUP_NAME;

  if (!masterName) return;

  const chats = await client.getChats();
  for (const chat of chats) {
    if (chat.isGroup && chat.name === masterName) {
      masterGroupId = _ser(chat.id);
      logger.info({ component: 'WhatsApp', masterName, masterGroupId }, 'Master group resolved');
      return;
    }
  }
  logger.warn({ component: 'WhatsApp', masterName }, 'Master group not found in chat list');
}

/**
 * Determine if a message is from a monitored group.
 */
async function isMonitoredGroup(msg) {
  // Use msg.from directly — avoids msg.getChat() Puppeteer call that throws 'r' error
  const groupId = msg.from;
  if (!groupId || !groupId.endsWith('@g.us')) return false;

  // B7: check dedicated monitored column — one condition, no heuristics
  const groupRecord = getGroup(groupId);
  if (groupRecord && groupRecord.monitored === 1) return true;

  // Fallback: check static groups.json by name (requires getChat, wrap safely)
  try {
    const chat = await msg.getChat();
    const groupsConfig = loadGroupsConfig();
    const monitored = groupsConfig.monitored || [];
    return monitored.includes(chat.name);
  } catch (_) {
    return false;
  }
}

/**
 * Handle a message from a monitored group.
 */
async function handleGroupMessage(msg, { alreadySaved = false } = {}) {
  try {
    const chat = await msg.getChat();
    const contact = await msg.getContact();
    const groupId = _ser(chat.id);
    let sender = contact.pushname || contact.number || msg.from;
    // Resolve sender phone: if LID, use signal repository; otherwise strip digits
    let senderJidRaw = msg.author || msg.from || '';
    let senderPhone = null;
    let senderLid = null;
    let recoveredFromGroupJid = false;

    // P-031: Guard against the group JID standing in as the sender. When
    // msg.author is null (system/announcement messages) senderJidRaw falls back
    // to msg.from — the group JID — which must never become a sender name or a
    // fabricated phone. The real author is on msg.id.participant (wWeb form, i.e.
    // @c.us or @lid via the Baileys shim); prefer it. Never emit group-JID digits.
    if (senderJidRaw.includes('@g.us')) {
      const participant = msg.id?.participant;
      if (participant && !participant.includes('@g.us')) {
        senderJidRaw = participant;
        recoveredFromGroupJid = true;
        // The original `contact` describes the group/system sender, not the real
        // participant — re-resolve it for the display name.
        try {
          const pContact = await msg._client?.getContactById(participant);
          sender = (pContact && (pContact.pushname || pContact.number)) || 'unknown';
        } catch (_) {
          sender = 'unknown';
        }
      } else {
        // No resolvable participant — use unknown, never the group JID.
        sender = 'unknown';
        senderJidRaw = ''; // prevent further resolution from group JID
      }
    }

    if (senderJidRaw.includes('@lid')) {
      senderLid = senderJidRaw.split('@')[0];
      try { const resolved = await getPhoneByJid(senderJidRaw); if (resolved) senderPhone = resolved.replace(/\D/g, ''); } catch (_) {}
    } else if (recoveredFromGroupJid) {
      // Participant recovered from a group JID: its user part IS the phone. The
      // original `contact` describes the group here, so don't read its number.
      senderPhone = senderJidRaw.split('@')[0].replace(/\D/g, '') || null;
    } else if (senderJidRaw) {
      senderPhone = (contact.number || '').replace(/\D/g, '') || null;
    }

    // Resolve message body — for media, try to extract content
    const groupRecord = getGroup(groupId);
    let body = msg.body || '';
    // Attachment types worth extracting even when the message also carries caption text
    // (e.g. a teacher captions an image with "מצ\"ב מכתב" and attaches the actual letter).
    const alwaysMediaTypes = ['image', 'sticker', 'document', 'audio', 'ptt'];
    const isMedia = alwaysMediaTypes.includes(msg.type)
      || (!body.trim() && ['video', 'location', 'vcard'].includes(msg.type));
    const isImageMsg = isMedia && (msg.type === 'image' || msg.type === 'sticker');
    if (isMedia) {
      // Archive ALL media attachments to disk for retry/retroactive access
      let archived = null;
      try {
        archived = await archiveMedia(msg, groupId, chat.name);
      } catch (archErr) {
        logger.warn({ component: 'WhatsApp', group: chat.name, err: archErr.message }, 'Media archive failed (non-blocking)');
      }

      const captionText = (msg.body || '').trim();
      let mediaProcessed = false;
      let mediaError = null;

      if (isImageMsg) {
        const caption = captionText ? ` (caption: ${captionText.substring(0, 100)})` : '';
        // Process images from ALL groups (not just school) — ISSUE-2026-08-24
        logger.info({ component: 'WhatsApp', group: chat.name }, 'Processing image attachment');
        const described = await processMediaMessage(msg, groupRecord, chat.name, { forceVision: true }).catch((e) => { mediaError = e.message; return null; });
        body = described ? `${described}${caption}` : `[תמונה${caption}]`;
        // A bare '[תמונה]' means vision + OCR both returned nothing — treat as
        // unreadable so it gets flagged for retry (not silently "processed").
        mediaProcessed = !!described && described !== '[תמונה]';
        if (mediaProcessed) logger.info({ component: 'WhatsApp', ocrPreview: described.substring(0, 80) }, 'Image OCR result');
        else mediaError = mediaError || 'vision/OCR returned no text';
      } else if (msg.type === 'video') {
        // Archived only; no text extraction expected — not a failure.
        body = captionText || '[וידאו]';
        mediaProcessed = true;
      } else if (['document', 'audio', 'ptt'].includes(msg.type)) {
        const extracted = await processMediaMessage(msg, groupRecord, chat.name).catch((e) => { mediaError = e.message; return null; });
        // parseDocument returns '[... — לא הצלחתי לקרוא]' when a parser errors — that's a failure worth retrying.
        const ok = extracted && !/לא הצלחתי לקרוא/.test(extracted);
        if (ok) {
          body = extracted;
          mediaProcessed = true;
          logger.info({ component: 'WhatsApp', group: chat.name, preview: extracted.substring(0, 80) }, 'Media extracted');
        } else {
          const mediaLabel = { audio: '[הקלטה קולית]', ptt: '[הקלטה קולית]', document: '[מסמך]' };
          body = mediaLabel[msg.type] || '[מדיה]';
          mediaError = mediaError || 'extraction returned no content';
        }
      } else {
        // location / vcard — no content extraction, nothing to archive/retry.
        const mediaLabel = { location: '[מיקום]', vcard: '[איש קשר]' };
        body = mediaLabel[msg.type] || '[מדיה]';
      }

      // Track media status in DB (applied after messageId is assigned below).
      // location/vcard aren't archivable attachments → don't track them.
      const isArchivableType = ['image', 'sticker', 'document', 'audio', 'ptt', 'video'].includes(msg.type);
      if (isArchivableType) {
        msg._mediaTrack = {
          type: msg.type,
          path: archived ? archived.path : null,
          status: mediaProcessed ? 'processed' : 'failed',
          error: mediaProcessed ? null : mediaError,
          failed: !mediaProcessed,
          caption: captionText,
        };
      }
    }

    // Shared links — a Google Docs/Sheets/Slides/Drive URL arrives as a plain
    // text message (not an attachment). Fetch and append the content so the
    // agent classifies on the actual document, not just the bare link.
    // Runs for text messages too (after the media block above).
    const GOOGLE_URL_REGEX = /https?:\/\/(?:docs|drive)\.google\.com\/\S+/i;
    const googleLinkMatch = body.match(GOOGLE_URL_REGEX);
    if (googleLinkMatch) {
      try {
        const linkContent = await extractFromUrl(googleLinkMatch[0], chat.name);
        if (linkContent) {
          body = body.trim() ? `${body}\n${linkContent}` : linkContent;
          logger.info({ component: 'WhatsApp', group: chat.name, preview: linkContent.substring(0, 80) }, 'Google link content extracted');
        }
      } catch (e) {
        logger.warn({ component: 'WhatsApp', group: chat.name, err: e.message }, 'Google link extraction failed (non-blocking)');
      }
    }

    // Save to DB (skip if caller already saved to avoid duplicates)
    let messageId;
    if (!alreadySaved) {
      const quotedContextJson = extractQuotedContext(msg);
      messageId = saveMessage({ group_id: groupId, sender, body, timestamp: msg.timestamp * 1000, stanza_id: msg.id?.id, sender_phone: senderPhone, sender_lid: senderLid, quoted_context_json: quotedContextJson });
      recordMessagePersisted();
    } else {
      // Update the already-saved row with the extracted body if we got real content
      const row = getDB().prepare('SELECT id FROM messages WHERE group_id=? AND timestamp=? ORDER BY id DESC LIMIT 1').get(groupId, msg.timestamp * 1000);
      messageId = row ? row.id : null;
      if (messageId && isMedia && body !== '[מדיה]' && body !== '[תמונה]' && body !== '[מסמך]') {
        getDB().prepare('UPDATE messages SET body=? WHERE id=?').run(body, messageId);
      }
    }

    // Track media processing status in DB
    if (messageId && msg._mediaTrack) {
      try {
        updateMessageMedia(messageId, {
          media_type: msg._mediaTrack.type,
          media_path: msg._mediaTrack.path,
          media_status: msg._mediaTrack.status,
          media_error: msg._mediaTrack.error
        });
      } catch (_) {}
    }

    logger.info({ component: 'WhatsApp', group: chat.name, sender, bodyPreview: body.substring(0, 60) }, 'Message from group');

    // Build group context for agent
    const groupDescription = (groupRecord && groupRecord.description) ? groupRecord.description : null;

    // Fetch recent messages from this group for context (exclude the current message)
    const recentMessages = messageId
      ? getRecentGroupMessages(groupId, 20).filter(m => {
          // Exclude the message we just saved (it's the current one)
          const bodyMatch = m.body === body && Math.abs(m.timestamp - (msg.timestamp * 1000)) < 5000;
          return !bodyMatch;
        })
      : getRecentGroupMessages(groupId, 20);

    // Event/task extraction — save to DB only; Lipa (OpenClaw) handles surfacing to master group
    const msgIsBacklog = isBacklogMessage(msg.timestamp * 1000);

    // ISSUE-018: Skip notice extraction for messages sent by Aviv or Liat themselves.
    // Their own messages should never be re-broadcast to the master group.
    const senderNumber = (contact.number || '').replace(/\D/g, '');
    const ownerPhones = [config.AVIV_PHONE, config.LIAT_PHONE].map(p => String(p).replace(/\D/g, ''));
    if (ownerPhones.includes(senderNumber)) {
      logger.info({ component: 'WhatsApp', group: chat.name, sender }, 'Skipping notice extraction for owner message');
      if (messageId) markMessageTerminal(messageId, 'NOT_ACTIONABLE', 'owner message');
      return;
    }

    // ── Migration gate: skip ALL LLM classification when Instinct handles it ──
    // Raw bridge forwarding (saveMessage → bridge_outbox) already happened above.
    // Setting DISABLE_GROUP_CLASSIFY=1 skips notice extraction, classification,
    // calendar events, side-effects — zero model calls on group messages.
    if (config.DISABLE_GROUP_CLASSIFY === '1' || process.env.DISABLE_GROUP_CLASSIFY === '1') {
      logger.info({ component: 'WhatsApp', group: chat.name, sender }, 'Group classify DISABLED (migration) — skipping LLM pipeline');
      if (messageId) markMessageTerminal(messageId, 'SKIPPED', 'group_classify_disabled');
      return;
    }

    // Media extraction failed — surface a notice with what we know (caption,
    // group, sender) and leave the message flagged for retry. We NEVER ask the
    // family to open the attachment themselves; the /media/retry job will keep
    // trying, and the archived file lets us answer "מה במכתב?" retroactively.
    if (messageId && msg._mediaTrack && msg._mediaTrack.failed) {
      try {
        const t = msg._mediaTrack;
        const typeLabelHe = { document: 'מסמך', audio: 'הקלטה', ptt: 'הקלטה קולית', image: 'תמונה', sticker: 'תמונה', video: 'סרטון' }[t.type] || 'קובץ';
        const capPart = t.caption ? ` כיתוב: "${t.caption.substring(0, 120)}".` : '';
        const noticeContent = `📎 הגיע ${typeLabelHe} מ-${sender} בקבוצה "${chat.name}" שעדיין לא הצלחתי לקרוא.${capPart} אנסה שוב אוטומטית בקרוב ואעדכן.`;
        saveNotice({
          group_name: chat.name,
          content: noticeContent,
          relevance_date: new Date(msg.timestamp * 1000).toLocaleDateString('en-CA', { timeZone: config.TIMEZONE || 'Asia/Jerusalem' }),
          source_timestamp: msg.timestamp * 1000,
          message_timestamp: msg.timestamp * 1000,
          urgency_hint: 'routine',
        });
        logger.warn({ component: 'WhatsApp', group: chat.name, type: t.type, err: t.error }, 'Media unreadable — notice created, flagged for retry');
      } catch (e) {
        logger.error({ component: 'WhatsApp', err: e.message }, 'Failed to create media-failure notice');
      }
    }

    const agentResult = await handleGroupEvent(body, chat.name, sender, groupDescription, recentMessages, msg.timestamp * 1000, isImageMsg, msgIsBacklog, groupRecord?.primary_child || null, messageId);

    // O9: deliver form-fill offers to the master group immediately
    if (agentResult.sideEffects) {
      for (const se of agentResult.sideEffects) {
        if (se.type === 'offer_form_fill' && se.ok && se.message) {
          try {
            if (!masterGroupId) await resolveMasterGroup();
            if (masterGroupId) {
              await client.sendMessage(masterGroupId, se.message);
              logger.info({ component: 'WhatsApp', group: chat.name, child: se.child }, 'Form-fill offer sent to master group');
            }
          } catch (offerErr) {
            logger.warn({ component: 'WhatsApp', err: offerErr.message }, 'Form-fill offer delivery failed');
          }
        }
      }
    }

    // If agent decided this image is worth reading, run vision now and upsert the notice
    if (isImageMsg && agentResult.downloadImage) {
      logger.info({ component: 'WhatsApp', group: chat.name, sender }, 'Agent requested image download');
      try {
        const described = await processMediaMessage(msg, groupRecord, chat.name, { forceVision: true });
        if (described) {
          logger.info({ component: 'WhatsApp', preview: described.substring(0, 100) }, 'Image described');
          if (messageId && described !== '[תמונה]') setMediaStatus(messageId, 'processed', null);
          // Try UPDATE first (old path: agent also saved a notice)
          const updated = getDB().prepare(
            'UPDATE notices SET content = ? WHERE source_timestamp = ? AND group_name = ? AND dismissed = 0'
          ).run(described, msg.timestamp * 1000, chat.name);
          // ISSUE-019: With tool calling, agent may only call download_image without add_notice.
          // If UPDATE found no row, INSERT a new notice with the described content.
          if (updated.changes === 0) {
            saveNotice({
              group_name: chat.name,
              content: described,
              relevance_date: new Date(msg.timestamp * 1000).toLocaleDateString('en-CA', { timeZone: config.TIMEZONE || 'Asia/Jerusalem' }),
              source_timestamp: msg.timestamp * 1000,
              urgency_hint: 'routine',
            });
            logger.info({ component: 'WhatsApp', group: chat.name }, 'Image notice created (new)');
            if (messageId) markMessageTerminal(messageId, 'NOTICE_CREATED', null, null);
          }
        }
      } catch (e) {
        logger.error({ component: 'WhatsApp', err: e.message }, 'Vision post-processing error');
      }
    }

  } catch (err) {
    logger.error({ component: 'WhatsApp', err: err.message }, 'handleGroupMessage error');
  }
}

// Authorized identifiers - phone numbers OR WhatsApp LIDs (new privacy format)
const ALLOWED_NUMBERS = new Set([
  config.AVIV_PHONE, // primary parent phone
  config.LIAT_PHONE, // secondary parent phone
]);

// ── D1: reaction → feedback mapping ───────────────────────────────────────────
// Family reactions on the bot's own messages become 'good'/'bad' feedback rows.
// The emoji sets are env-configurable (comma-separated) so the family can tune
// which reactions count without a code change.
function buildEmojiFeedbackMap() {
  const parse = (v, dflt) => (v || dflt).split(',').map(s => s.trim()).filter(Boolean);
  const map = {};
  for (const e of parse(process.env.FEEDBACK_EMOJI_GOOD, '👍,❤️,✅')) map[e] = 'good';
  for (const e of parse(process.env.FEEDBACK_EMOJI_BAD,  '👎,❌'))    map[e] = 'bad';
  return map;
}
const EMOJI_FEEDBACK = buildEmojiFeedbackMap();

async function isSenderAuthorized(msg) {
  try {
    const contact = await msg.getContact();
    // contact.number may be a string or number - coerce to string
    const number = String(contact.number || '').trim();
    if (number && ALLOWED_NUMBERS.has(number)) return true;
    // For @c.us JIDs, check the user part directly
    const senderJid = msg.author || msg.from || '';
    const authorUser = senderJid.split('@')[0].trim();
    if (!senderJid.endsWith('@lid') && authorUser && ALLOWED_NUMBERS.has(authorUser)) return true;
    // For @lid JIDs, resolve to phone via signalRepository
    if (senderJid.endsWith('@lid')) {
      try {
        const resolvedPhone = await getPhoneByJid(senderJid);
        if (resolvedPhone) {
          const phoneNum = resolvedPhone.replace(/^\+/, '');
          if (ALLOWED_NUMBERS.has(phoneNum)) return true;
        }
      } catch (e) {
        logger.warn({ component: 'WhatsApp', err: e.message, lid: senderJid }, 'LID resolution failed in auth check');
      }
    }
    // Log the actual ID so we can diagnose mismatches
    logger.warn({ component: 'WhatsApp', senderId: senderJid, number }, 'Unauthorized sender');
    return false;
  } catch (e) {
    logger.warn({ component: 'WhatsApp', err: e.message }, 'Could not resolve sender contact');
    return false;
  }
}

/**
 * Check if a message in the master group is directed at the bot.
 * Returns true if the message mentions the bot by name/alias or is a reply to the bot.
 */
function isAddressedToBot(body, quotedFromMe) {
  if (quotedFromMe) return true; // reply to bot's own message
  const lower = body.toLowerCase();
  const botName = config.BOT_NAME.toLowerCase();
  const botAlt = config.BOT_NAME_ALT.toLowerCase();
  return lower.includes(botName) || lower.includes(botAlt);
}

/**
 * Master group command handling — DISABLED.
 * All master group conversation is now handled by Lipa (OpenClaw).
 * This bot (Tudat) only posts scheduled automations (reminders, digest, check-ins).
 * The function is kept as a no-op stub because it's still referenced by message routing.
 */
async function handleMasterGroupCommand(_msg) {
  // OpenClaw handles most master group conversation. A couple of explicit
  // group-monitoring commands are handled deterministically here:
  //   "נטר <שם קבוצה>"   → start monitoring matching groups
  //   "התעלם <שם קבוצה>" → stop monitoring / ignore matching groups
  const body = (_msg && _msg.body ? _msg.body : '').trim();
  if (!body) return;

  const monitorMatch = body.match(/^נטר\s+(.+)$/);
  const ignoreMatch  = body.match(/^התעלם\s+(.+)$/);
  if (!monitorMatch && !ignoreMatch) return;

  const groupName = (monitorMatch ? monitorMatch[1] : ignoreMatch[1]).trim();
  try {
    const rows = getDB().prepare('SELECT id, name FROM groups WHERE name LIKE ?').all(`%${groupName}%`);
    if (rows.length === 0) {
      await sendToMasterGroup(`❓ לא מצאתי קבוצה בשם: ${groupName}`);
      return;
    }
    if (monitorMatch) {
      for (const r of rows) setGroupMonitoring(r.id, { monitored: true });
    } else {
      for (const r of rows) setGroupMonitoring(r.id, { monitored: false, relatedTo: 'ignored' });
    }
    const header = monitorMatch
      ? `✅ מתחיל לנטר קבוצות שמכילות: ${groupName}`
      : `✅ מתעלם מקבוצות שמכילות: ${groupName}`;
    await sendToMasterGroup(`${header}\n${rows.map(r => `• ${r.name}`).join('\n')}`);
    logger.info({ component: 'WhatsApp', groupName, monitored: !!monitorMatch, matched: rows.length }, 'monitor/ignore command applied');
  } catch (e) {
    logger.error({ component: 'WhatsApp', err: e.message }, 'monitor/ignore command error');
  }
}

/**
 * On startup: replay any unprocessed commands from the master group (last 2 hours).
 * Catches commands that arrived while the bot was down/restarting.
 */
async function replayMasterGroupCommands() {
  if (!masterGroupId) return;
  try {
    const masterChat = await client.getChatById(masterGroupId);
    if (!masterChat) return;

    const msgs = await masterChat.fetchMessages({ limit: 50 });
    const cutoff = Date.now() - 2 * 60 * 60 * 1000; // last 2 hours
    let replayed = 0;

    for (const msg of msgs) {
      const msgTs = msg.timestamp * 1000;
      if (msgTs < cutoff) continue;
      if (msg.fromMe) continue; // skip bot's own messages
      const msgId = _ser(msg.id);
      if (isMessageProcessed(msgId)) continue; // already handled
      markMsgProcessed(msgId);
      logger.info({ component: 'WhatsApp', bodyPreview: (msg.body || '').substring(0, 60) }, 'Replaying missed master command');
      await handleMasterGroupCommand(msg);
      replayed++;
    }

    if (replayed > 0) {
      logger.info({ component: 'WhatsApp', replayed }, 'Replayed missed master group commands');
    }
  } catch (err) {
    logger.error({ component: 'WhatsApp', err: err.message }, 'replayMasterGroupCommands error');
  }
}

/**
 * Scan the last 72 hours of messages from a group chat and process them.
 */
async function scanGroupHistory(chat, { saveDays = 7, parseDays = 1 } = {}) {
  try {
    const fetchLimit = saveDays > 7 ? 500 : 200;
    const msgs = await chat.fetchMessages({ limit: fetchLimit });
    // Save up to saveDays for context; parse+act on last parseDays
    const saveCutoff  = Date.now() - (saveDays  * 24 * 60 * 60 * 1000);
    const parseCutoff = Date.now() - (parseDays * 24 * 60 * 60 * 1000);
    let scanned = 0;
    let saved = 0;
    let skippedProcessed = 0;

    logger.info({ component: 'WhatsApp', group: chat.name, fetched: msgs.length }, 'History scan started');

    const groupId = _ser(chat.id);

    for (const msg of msgs) {
      const msgTs = msg.timestamp * 1000;
      if (msgTs < saveCutoff) continue;
      if (msg.fromMe) continue;

      const msgId = _ser(msg.id);
      const contact = await msg.getContact().catch(() => null);
      let bfSender = contact?.pushname || contact?.number || msg.author || 'unknown';
      // Resolve phone from LID if needed
      let bfJidRaw = msg.author || msg.from || '';
      let bfSenderPhone = null;
      let bfSenderLid = null;
      // P-031: guard against group JID as sender (same as handleGroupMessage)
      let bfRecoveredFromGroupJid = false;
      if (bfJidRaw.includes('@g.us')) {
        const participant = msg.id?.participant;
        if (participant && !participant.includes('@g.us')) {
          bfJidRaw = participant;
          bfRecoveredFromGroupJid = true;
          try {
            const pContact = await msg._client?.getContactById(participant);
            bfSender = (pContact && (pContact.pushname || pContact.number)) || 'unknown';
          } catch (_) { bfSender = 'unknown'; }
        } else {
          bfSender = 'unknown';
          bfJidRaw = '';
        }
      }
      const sender = bfSender;
      if (bfJidRaw.includes('@lid')) {
        bfSenderLid = bfJidRaw.split('@')[0];
        try { const resolved = await getPhoneByJid(bfJidRaw); if (resolved) bfSenderPhone = resolved.replace(/\D/g, ''); } catch (_) {}
      } else if (bfRecoveredFromGroupJid) {
        bfSenderPhone = bfJidRaw.split('@')[0].replace(/\D/g, '') || null;
      } else if (bfJidRaw) {
        bfSenderPhone = (contact?.number || '').replace(/\D/g, '') || null;
      }

      // Resolve body — use placeholder for media messages
      let body = msg.body || '';
      if (!body.trim()) {
        const mediaLabel = { image: '[תמונה]', video: '[וידאו]', audio: '[הקלטה קולית]', document: '[מסמך]', sticker: '[מדבקה]', location: '[מיקום]' };
        body = mediaLabel[msg.type] || '[מדיה]';
      }

      // Always save to DB for context
      const bfQuotedContextJson = extractQuotedContext(msg);
      saveMessage({ group_id: groupId, sender, body, timestamp: msgTs, stanza_id: msg.id?.id, sender_phone: bfSenderPhone, sender_lid: bfSenderLid, quoted_context_json: bfQuotedContextJson });
      recordMessagePersisted();
      saved++;

      // Only parse+act on recent messages we haven't processed
      if (msgTs < parseCutoff) continue;
      if (isMessageProcessed(msgId)) { skippedProcessed++; continue; }
      markMsgProcessed(msgId);
      await handleGroupMessage(msg, { alreadySaved: true });
      scanned++;
    }

    logger.info({ component: 'WhatsApp', group: chat.name, scanned, saved, skippedProcessed }, 'History scan complete');
  } catch (err) {
    logger.error({ component: 'WhatsApp', group: chat.name, err: err.message }, 'scanGroupHistory error');
  }
}

/**
 * Internal: validate → repair (LLM) → minimal fallback → DM Aviv pipeline.
 * Returns { ok: true, text: <finalText> } if message can be sent,
 * or handles the DM Aviv step and returns { ok: false }.
 */
async function applyRepairPipeline(text) {
  // Step 1: validate
  let v = validateOutgoing(text);
  if (v.ok) return { ok: true, text };

  logger.warn({ component: 'OutgoingGate', reason: v.reason, original: text.substring(0, 200) }, 'Message failed validation');

  // Step 2: repair via LLM
  const repaired = await repairMessage(text, v.reason).catch(() => null);
  if (repaired) {
    const vr = validateOutgoing(repaired);
    if (vr.ok) {
      logger.info({ component: 'OutgoingGate', preview: repaired.substring(0, 100) }, 'Sending repaired message');
      return { ok: true, text: repaired };
    }
  }

  // Step 3: minimal fallback — strip tags + cap at 100 chars
  const timeMatch = text.match(/\d{1,2}:\d{2}/);
  const fallbackBase = text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().substring(0, 100);
  const fallback = timeMatch ? `💡 ${fallbackBase}` : null;
  if (fallback && validateOutgoing(fallback).ok) {
    logger.info({ component: 'OutgoingGate', fallback }, 'Sending fallback');
    return { ok: true, text: fallback };
  }

  // Step 4: DM Aviv — never lose information silently
  const avivJid = `${config.AVIV_PHONE}@c.us`;
  const dmText = `⚠️ ניסיתי לשלוח לקבוצה אבל ההודעה לא עברה בדיקת איכות.\nסיבה: ${v.reason}\n\nתוכן גולמי:\n${text.substring(0, 300)}`;
  logger.warn({ component: 'OutgoingGate' }, 'All repair attempts failed. DMing Aviv.');
  if (client) {
    await client.sendMessage(avivJid, dmText).catch(e => logger.error({ component: 'OutgoingGate', err: e.message }, 'DM also failed'));
  }
  return { ok: false };
}

/**
 * Send a message to the master group.
 */
function logOutgoingDM(jid, text) {
  try {
    // Log messages sent to Aviv's DM (not master group)
    const avivJid = `${config.AVIV_PHONE}@c.us`;
    if (jid === avivJid || jid === config.AVIV_PHONE) {
      appendDMHistory({ jid: avivJid, fromMe: true, body: text, ts: Date.now(), type: 'chat' });
    }
  } catch (_) {}
}

async function sendToMasterGroup(text) {
  if (!client) {
    logger.warn({ component: 'WhatsApp' }, 'Client not initialized, cannot send message.');
    return;
  }

  if (!masterGroupId) {
    logger.warn({ component: 'WhatsApp' }, 'Master group not resolved yet, trying to resolve...');
    await resolveMasterGroup();
    if (!masterGroupId) {
      logger.warn({ component: 'WhatsApp', textPreview: text.substring(0, 60) }, 'Still no master group. Message not sent');
      return;
    }
  }

  const result = await applyRepairPipeline(text);
  if (!result.ok) return;
  try {
    await client.sendMessage(masterGroupId, result.text);
    logger.info({ component: 'WhatsApp', textPreview: result.text.substring(0, 60) }, 'Sent to master group');
    // Log outbound group message to dm-history.jsonl (used by /chat-history for group context)
    appendDMHistory({ jid: masterGroupId, fromMe: true, body: result.text, ts: Date.now(), type: 'chat' });
  } catch (err) {
    logger.error({ component: 'WhatsApp', err: err.message }, 'sendToMasterGroup error');
  }
}

// M2: allowed document mimetypes, keyed by lowercased file extension. Anything
// not in this map is rejected before we read the file off disk.
const DOCUMENT_MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};
const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024; // WhatsApp caps documents at 15MB.

/**
 * Send a document (PDF, DOCX, XLSX, PNG, JPG) to any WhatsApp chat.
 * @param {string} jid — target chat JID; defaults to the master group when omitted.
 * @param {string} filePath — absolute path to the file on disk.
 * @param {string} [fileName] — display name shown in WhatsApp (defaults to the basename).
 * @param {string} [caption] — optional caption text.
 * @returns {{ ok: true, jid: string, fileName: string }}
 * @throws if the client isn't ready, the file is missing, the type is disallowed,
 *   or the file exceeds the 15MB cap.
 */
async function sendDocumentToChat(jid, filePath, fileName, caption) {
  if (!client) {
    throw new Error('WhatsApp client not initialized');
  }

  // Default the target to the master group, resolving it if we haven't yet.
  let targetJid = jid;
  if (!targetJid) {
    if (!masterGroupId) await resolveMasterGroup();
    targetJid = masterGroupId;
  }
  if (!targetJid) {
    throw new Error('No target chat (master group not resolved)');
  }

  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const ext = path.extname(filePath).toLowerCase();
  const mimetype = DOCUMENT_MIME_TYPES[ext];
  if (!mimetype) {
    throw new Error(`Unsupported file type: ${ext || '(none)'} (allowed: ${Object.keys(DOCUMENT_MIME_TYPES).join(', ')})`);
  }

  const stat = fs.statSync(filePath);
  if (stat.size > MAX_DOCUMENT_BYTES) {
    throw new Error(`File too large: ${(stat.size / 1024 / 1024).toFixed(1)}MB (max 15MB)`);
  }

  const resolvedName = fileName || path.basename(filePath);
  const mediaObj = {
    data: fs.readFileSync(filePath).toString('base64'),
    mimetype,
    filename: resolvedName,
  };

  await client.sendMessage(targetJid, mediaObj, { caption: caption || '' });
  logger.info(
    { component: 'WhatsApp', jid: targetJid, fileName: resolvedName, mimetype, bytes: stat.size },
    'Sent document'
  );

  // M4: best-effort auto-mark any matching pending artifact promise as delivered.
  // Lazy require to avoid circular deps; never let this break the send flow.
  try {
    const { getDB, markArtifactDelivered } = require('./db');
    const rows = getDB().prepare(
      "SELECT id, description FROM bot_tasks WHERE task_type = 'artifact_promise' AND status = 'pending'"
    ).all();
    const match = rows.find(r =>
      r.description && (r.description.includes(resolvedName) || r.description.includes(filePath))
    );
    if (match) {
      markArtifactDelivered(match.id, filePath);
      console.log('[WhatsApp] Artifact promise auto-marked delivered:', match.id);
    }
  } catch (err) {
    logger.warn({ component: 'WhatsApp', err: err.message }, 'Artifact promise auto-mark failed');
  }

  return { ok: true, jid: targetJid, fileName: resolvedName };
}

/**
 * Send a message to the master group and return the WhatsApp message ID.
 * Used by the scheduler for follow-up tracking.
 */
async function sendToMasterGroupWithId(text) {
  if (!client || !masterGroupId) return null;
  const result = await applyRepairPipeline(text);
  if (!result.ok) return null;
  try {
    const sentMsg = await client.sendMessage(masterGroupId, result.text);
    return _ser(sentMsg.id);
  } catch (err) {
    logger.error({ component: 'WhatsApp', err: err.message }, 'sendToMasterGroupWithId error');
    return null;
  }
}

/**
 * Send a message to the master group with @mentions.
 * mentionIds: array of 'phonenumber@c.us' strings
 * Returns the sent message ID (for follow-up tracking).
 */
async function sendToMasterGroupWithMentions(text, mentionIds = []) {
  if (!client || !masterGroupId) return null;
  const result = await applyRepairPipeline(text);
  if (!result.ok) return null;
  try {
    const sentMsg = await client.sendMessage(masterGroupId, result.text, { mentions: mentionIds });
    logger.info({ component: 'WhatsApp', textPreview: result.text.substring(0, 60) }, 'Sent with mentions to master group');
    return _ser(sentMsg.id);
  } catch (err) {
    // Fallback to plain send if mentions not supported
    logger.warn({ component: 'WhatsApp', err: err.message }, 'Mentions failed, sending plain');
    try {
      const sentMsg = await client.sendMessage(masterGroupId, result.text);
      return _ser(sentMsg.id);
    } catch (e2) {
      logger.error({ component: 'WhatsApp', err: e2.message }, 'sendToMasterGroupWithMentions error');
      return null;
    }
  }
}

/**
 * Get all available WhatsApp groups.
 */
async function getGroups() {
  if (!client) return [];
  try {
    const chats = await client.getChats();
    return chats
      .filter(c => c.isGroup)
      .map(c => ({ id: _ser(c.id), name: c.name }));
  } catch (err) {
    logger.error({ component: 'WhatsApp', err: err.message }, 'getGroups error');
    return [];
  }
}

/**
 * ISSUE-021: Watchdog — detects prolonged disconnection during daytime and writes
 * /tmp/bot-stuck-alert.json so Lipa (OpenClaw heartbeat) can DM Aviv.
 * Started once; survives client reinitializations.
 */
/**
 * DEPRECATED: Old disconnect watchdog (ISSUE-021) — replaced by src/watchdog.js
 * which provides 3-layer zombie detection. Kept as no-op stub so callers don't break.
 */
function startDisconnectWatchdog() {
  logger.info({ component: 'Watchdog' }, 'Old disconnect watchdog disabled — replaced by 3-layer watchdog.js');
}

/**
 * Initialize the WhatsApp client.
 */
function initWhatsApp() {
  startDisconnectWatchdog(); // ISSUE-021: start once, guard against duplicate starts
  client = new BaileysClient();

  client.on('qr', (qr) => {
    logger.info({ component: 'WhatsApp' }, 'Scan the QR code below to connect');
    qrcode.generate(qr, { small: true });
    // Also save as PNG so it can be shared
    try {
      const QRCode = require('qrcode');
      QRCode.toFile('/tmp/whatsapp-qr.png', qr, { width: 400 }, (err) => {
        if (!err) logger.info({ component: 'WhatsApp' }, 'QR image saved to /tmp/whatsapp-qr.png');
      });
    } catch (_) {}

    // I2: a QR is being shown → we are not connected and need a scan.
    _awaitingQr = true;

    // I2: if a session already existed on disk, this QR means the session was
    // invalidated (logged out / creds rotated) rather than a first-time pairing.
    // That needs a human to re-scan, so alert Aviv immediately (once per event).
    try {
      const credsPath = path.join(__dirname, '..', '.baileys_auth', 'creds.json');
      const hadSession = fs.existsSync(credsPath);
      if (hadSession && !_qrInvalidationAlerted) {
        _qrInvalidationAlerted = true;
        logger.error({ component: 'WhatsApp' }, 'QR requested but a session already existed — session invalidated, re-pair required');
        try {
          require('./health').sendAlertDirect(
            '🔴 חיבור הוואטסאפ נותק (ה-session נמחק). צריך לסרוק QR מחדש: פתח וואטסאפ בטלפון של הבוט → מכשירים מקושרים → סרוק את הקוד.'
          );
        } catch (e) {
          logger.error({ component: 'WhatsApp', err: e.message }, 'Failed to send session-invalidated alert');
        }
      }
    } catch (_) {}
  });

  const { startReconciliation } = require('./groupReconciliation');

  client.on('disconnected', () => {
    _lastDisconnectMs = Date.now();
  });

  client.on('ready', async () => {
    // Set WA client ref immediately for LID resolution (before resolveJids delay)
    setBabysitterWaClient(client);
    // Mark reconnect point — messages older than this are backlog
    _backlogCutoffMs = Date.now() - 60000; // 1min grace for in-flight messages
    if (_lastDisconnectMs > 0) {
      const offlineMs = Date.now() - _lastDisconnectMs;
      logger.info({ component: 'WhatsApp', offlineMin: Math.round(offlineMs/60000), backlogCutoff: new Date(_backlogCutoffMs).toISOString() }, 'Reconnected after offline period');
    }
    // ISSUE-021: reset reconnect state on successful ready
    _disconnectedSinceMs = 0;
    _reconnectAttempts = 0;
    // I2: session is live again — clear QR/invalidation state
    _awaitingQr = false;
    _qrInvalidationAlerted = false;
    if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
    // Remove stale stuck-alert file if we successfully reconnected
    try { require('fs').unlinkSync('/tmp/bot-stuck-alert.json'); } catch (_) {}
    // I3: startup completed — flip the startup marker to 'connected' so the
    // external watchdog stops treating this process as still-booting.
    try { require('./startup-marker').markConnected(); } catch (_) {}
    logger.info({ component: 'WhatsApp' }, 'Client connected and ready');
    try {
      await resolveMasterGroup();
    } catch (resolveErr) {
      addInitError(resolveErr);
      logger.error({ component: 'WhatsApp', err: resolveErr.message }, 'resolveMasterGroup failed in ready handler — continuing init');
    }

    // ── Context prefetch on startup (ISSUE-022) ──────────────────────────────
    // Runs in a detached setTimeout so it cannot crash or delay the rest of startup.
    // Pre-fills dm-history.jsonl with the last 30 msgs from Aviv DM + master group
    // so /chat-history never returns zero right after a restart.
    setTimeout(async () => {
      try {
        const PREFETCH_LIMIT = 30;
        const chatsToPrefetch = [{ jid: `${config.AVIV_PHONE}@c.us`, label: 'Aviv DM' }];
        if (masterGroupId) chatsToPrefetch.push({ jid: masterGroupId, label: 'master group' });
        for (const { jid, label } of chatsToPrefetch) {
          try {
            const chat = await client.getChatById(jid);
            if (!chat) continue;
            const msgs = await chat.fetchMessages({ limit: PREFETCH_LIMIT });
            let written = 0;
            for (const m of msgs) {
              const ct = await m.getContact().catch(() => null);
              const senderName = (ct && (ct.pushname || ct.number)) || m.author || (m.fromMe ? 'bot' : 'unknown');
              appendDMHistory({ jid, fromMe: m.fromMe, phone: m.fromMe ? null : senderName, body: m.body || '', ts: m.timestamp * 1000, type: m.type });
              written++;
            }
            logger.info({ component: 'ContextPrefetch', label, written }, 'Wrote messages to dm-history.jsonl');
          } catch (e) { logger.warn({ component: 'ContextPrefetch', label, err: e.message }, 'Prefetch failed'); }
        }
      } catch (e) { logger.warn({ component: 'ContextPrefetch', err: e.message }, 'Top-level prefetch error'); }
    }, 5000);
    // ── End context prefetch ─────────────────────────────────────────────────

    // Check babysitter booking onboarding state + resolve JIDs
    setTimeout(() => {
      checkBabysitterOnboarding(sendToMasterGroup).catch(() => {});
      resolveJidsForBabysitters(client).catch(() => {});
    }, 8000);

    // Wire health monitor with client + master group
    try {
      const { initHealth } = require('./health');
      initHealth(client, masterGroupId);
    } catch (_) {}

    // Wire the (already-running) voice/health HTTP server to the live client
    try {
      setVoiceServerClient(client, getHealthState);
    } catch (_) { logger.error({ component: 'WhatsApp', err: _.message }, 'Failed to wire client into voice server'); }

    loadPendingGroupQuestionsFromDB();

    // Restore pending bot tasks from DB (survived restart)
    const pendingBotTasks = getPendingBotTasks();
    for (const task of pendingBotTasks) {
      const delay = Math.max(0, task.run_at - Date.now());
      const taskId = task.id;
      const taskMsg = task.check_in_message;
      setTimeout(async () => {
        if (claimBotTask(taskId)) {
          await sendToMasterGroup(taskMsg);
          console.log(`[BotTask] Fired on restore: "${taskMsg.substring(0, 60)}"`);
        }
      }, delay);
      console.log(`[BotTask] Scheduled: "${task.description.substring(0, 50)}" in ${Math.round(delay / 60000)}min`);
    }

    const groupsConfig = loadGroupsConfig();
    const monitoredNames = groupsConfig.monitored || [];
    const masterName = groupsConfig.master || config.MASTER_GROUP_NAME;

    // Get all group chats (with retry — whatsapp-web.js can fail on first attempt)
    let allChats = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        allChats = await client.getChats();
        break;
      } catch (chatErr) {
        console.warn(`[WhatsApp] getChats attempt ${attempt} failed:`, chatErr.message || String(chatErr));
        if (attempt < 3) await new Promise(r => setTimeout(r, 2000 * attempt));
      }
    }
    const groupChats = allChats.filter(c => c.isGroup);

    logger.info({ component: 'WhatsApp' }, 'Available groups:');
    groupChats.forEach(g => logger.info({ component: 'WhatsApp', groupName: g.name, groupId: _ser(g.id) }, 'Group'));

    // â"€â"€ Feature 2: New group detection â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
    for (const chat of groupChats) {
      const chatId = _ser(chat.id);
      const existing = getGroup(chatId);

      if (!existing) {
        // New group â€" save it
        saveGroup(chatId, chat.name);
        logger.info({ component: 'WhatsApp', groupName: chat.name }, 'New group detected');

        const isMonitored = monitoredNames.includes(chat.name);
        const isMaster = chat.name === masterName;

        if (isMonitored || isMaster) {
          // Already known / configured â€" mark as configured immediately
          setGroupRelatedTo(chatId, isMonitored ? 'monitored' : 'master');
        } else if (masterGroupId) {
          // Unknown group â€" ask master group who it belongs to
          const question = buildGroupQuestion(chat.name);
          try {
            const sentMsg = await client.sendMessage(masterGroupId, question);
            pendingGroupQuestions.set(_ser(sentMsg.id), chatId);
            savePendingGroupQuestion(_ser(sentMsg.id), chatId, stanzaIdOf(sentMsg.id));
            addToHistory('assistant', question);
            logger.info({ component: 'WhatsApp', groupName: chat.name }, 'Asked master group about new group');
          } catch (err) {
            logger.error({ component: 'WhatsApp', err: err.message }, 'Failed to send new-group question');
          }
        }
      }
    }

    // ── Feature 2b: Re-ask about monitored groups with no description ───────
    if (masterGroupId) {
      const noDesc = getMonitoredGroupsWithoutDescription();
      for (const grp of noDesc) {
        const question = buildGroupContextQuestion(grp.name);
        try {
          const sentMsg = await client.sendMessage(masterGroupId, question);
          pendingGroupQuestions.set(_ser(sentMsg.id), grp.id);
          savePendingGroupQuestion(_ser(sentMsg.id), grp.id, stanzaIdOf(sentMsg.id));
          addToHistory('assistant', question);
          logger.info({ component: 'WhatsApp', groupName: grp.name }, 'Asked about group context');
        } catch (err) {
          logger.error({ component: 'WhatsApp', groupName: grp.name, err: err.message }, 'Failed to ask about group');
        }
        await new Promise(r => setTimeout(r, 1000)); // small delay between messages
      }
    }

    // ── Feature 1: Startup history scan ─────────────────────────────────────
    // Use DB-monitored groups (not just static groups.json list)
    const monitoredChats = groupChats.filter(c => {
      const rec = getGroup(_ser(c.id));
      return (rec && rec.monitored === 1) || monitoredNames.includes(c.name);
    });
    for (const chat of monitoredChats) {
      await scanGroupHistory(chat);
    }

    // Replay any master group commands missed during downtime/restart
    await replayMasterGroupCommands();

    // Start group reconciliation (silent group detection + force-sync)
    startReconciliation(client, masterGroupId, scanGroupHistory);
  });

  client.on('authenticated', () => {
    logger.info({ component: 'WhatsApp' }, 'Authenticated.');

    // Watchdog: if ready doesn't fire within 2 minutes, the WA page is stuck.
    // Uses module-level _readyFailureCount so retries don't reset the counter.
    const readyWatchdog = setTimeout(async () => {
      _readyFailureCount++;
      const backoffMs = Math.min(_readyFailureCount * 5000, 30000); // 5s, 10s, 15s, 20s, 30s
      logger.error({ component: 'WhatsApp', attempt: _readyFailureCount, maxAttempts: MAX_READY_FAILURES, retrySec: backoffMs/1000 }, 'Ready event never fired');

      if (_readyFailureCount >= MAX_READY_FAILURES) {
        // Stop the loop — write flag file for Lipa to detect and DM Aviv out-of-band
        // (can't use sendAlertDirect — WhatsApp is the broken thing)
        logger.error({ component: 'WhatsApp', failures: _readyFailureCount }, 'Giving up after max failures. Writing alert flag for Lipa.');
        try {
          require('fs').writeFileSync('/tmp/bot-stuck-alert.json', JSON.stringify({
            ts: Date.now(),
            failures: _readyFailureCount,
            message: `Tudat stuck in reconnection loop (${_readyFailureCount} failed attempts). WhatsApp not responding. Check linked devices, may need QR re-scan.`
          }));
        } catch (flagErr) {
          logger.error({ component: 'WhatsApp', err: flagErr.message }, 'Failed to write alert flag');
        }
        return; // Stop reinitializing
      }

      try { await client.destroy(); } catch (_) {}
      setTimeout(() => initWhatsApp(), backoffMs);
    }, 2 * 60 * 1000);
    readyWatchdog.unref(); // don't keep process alive just for this

    // Cancel the watchdog and reset failure count once ready fires
    client.once('ready', () => {
      clearTimeout(readyWatchdog);
      _readyFailureCount = 0;
    });
  });

  // Detect when the bot is added to a new group (fires even with no text message)
  client.on('group_update', async (notification) => {
    try {
      console.log('[WhatsApp] group_update event:', JSON.stringify({
        type: notification.type,
        chatId: notification.chatId,
        author: notification.author,
      }));
    } catch (_) {}
  });

  client.on('group_join', async (notification) => {
    try {
      // Use getChatById — more reliable than notification.getChat() for group events
      const groupId = notification.chatId;
      if (!groupId || !groupId.endsWith('@g.us')) return;
      if (groupId === masterGroupId) return; // ignore master group itself

      // Retry up to 3 times with backoff (group metadata may not be available immediately)
      let chat = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          chat = await client.getChatById(groupId);
          if (chat) break;
        } catch (retryErr) {
          console.warn(`[WhatsApp] group_join getChatById attempt ${attempt} failed:`, retryErr.message || retryErr);
          if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
        }
      }
      const groupName = (chat && chat.name) || groupId;

      const existing = getGroup(groupId);
      if (!existing) {
        saveGroup(groupId, groupName);
        console.log(`[WhatsApp] Added to new group: "${groupName}" (${groupId})`);
        if (masterGroupId) {
          const question = buildGroupQuestion(groupName);
          const sentMsg = await client.sendMessage(masterGroupId, question);
          if (sentMsg) {
            pendingGroupQuestions.set(_ser(sentMsg.id), groupId);
            savePendingGroupQuestion(_ser(sentMsg.id), groupId, stanzaIdOf(sentMsg.id));
            addToHistory('assistant', question);
          }
        }
      } else if (existing.monitored !== 1) {
        console.log(`[WhatsApp] Re-added to known group: "${groupName}"`);
      }
    } catch (err) {
      console.error('[WhatsApp] group_join handler error:', { message: err.message || String(err), code: err.code, stack: err.stack });
    }
  });

  client.on('auth_failure', (msg) => {
    logger.error({ component: 'WhatsApp', reason: msg }, 'Authentication failed');
    // ISSUE-009: log with timestamp so exact drop time is always visible
    const { checkAndAlert } = require('./health');
    checkAndAlert().catch(() => {});
  });

  client.on('disconnected', (reason) => {
    // ISSUE-009: log with ISO timestamp so the exact drop time is always visible in logs
    logger.warn({ component: 'WhatsApp', disconnectedAt: new Date().toISOString(), reason }, 'Client disconnected');

    // ISSUE-021: track disconnect time for watchdog
    _disconnectedSinceMs = _disconnectedSinceMs || Date.now();

    // Trigger health alert immediately (before client fully shuts down)
    const { sendAlertDirect } = require('./health');
    if (sendAlertDirect) {
      sendAlertDirect(`WhatsApp disconnected: ${reason}. Bot will stop receiving messages until re-linked.`).catch(() => {});
    }

    // ISSUE-021: Auto-reconnect with exponential backoff
    // Don't reconnect if we're in a QR/auth-needed state (LOGOUT or auth_failure)
    const noReconnectReasons = ['LOGOUT', 'CONFLICT', 'UNLAUNCHED'];
    if (noReconnectReasons.includes(reason)) {
      logger.warn({ component: 'WhatsApp', reason }, 'Disconnected — not attempting auto-reconnect (needs QR)');
      return;
    }
    if (_reconnectTimer) { clearTimeout(_reconnectTimer); _reconnectTimer = null; }
    _reconnectAttempts++;
    const delayMs = Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, _reconnectAttempts - 1), 15 * 60 * 1000); // cap at 15min
    logger.info({ component: 'WhatsApp', attempt: _reconnectAttempts, delaySec: Math.round(delayMs/1000) }, 'Scheduling reconnect');
    _reconnectTimer = setTimeout(async () => {
      _reconnectTimer = null;
      logger.info({ component: 'WhatsApp', attempt: _reconnectAttempts }, 'Attempting reconnect');
      try { await client.destroy(); } catch (_) {}
      initWhatsApp();
    }, delayMs);
  });

  // Graceful shutdown
  const shutdown = async () => {
    logger.info({ component: 'FamilyBot' }, 'Received SIGINT. Shutting down gracefully...');
    // I3: clear the startup marker so the watchdog doesn't flag a stale file.
    try { require('./startup-marker').clear(); } catch (_) {}
    try { await client.destroy(); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Pre-filter: skip non-text and trivially short/emoji-only messages
  // ISSUE-021: 'image' removed from skip set — images from monitored groups must reach handleGroupMessage
  const SKIP_MSG_TYPES = new Set(['sticker', 'audio', 'video', 'location', 'vcard']); // 'document' removed — PDFs/Word/Excel parsed by media-parser; 'image' removed — ISSUE-021
  const SKIP_REGEX = /^[\p{Emoji_Presentation}\s]{1,10}$|^(אוקיי|תודה|👍|ok|כן|לא|yes|no|ממ|יופי|ברור|בסדר|wow|nice)$/iu;

  client.on('message_create', async (msg) => {
    try {
      _lastActivityMs = Date.now(); // track last WA activity for health checks

      // Babysitter DM routing — forward to booking microservice
      if (!msg.from.endsWith('@g.us') && !msg.fromMe) {
        try {
          // Resolve JID to phone (handles both @c.us and @lid LID format)
          const phone = await getPhoneByJid(msg.from);
          logger.info({ component: 'WhatsApp', jid: msg.from, phone: phone || '(unknown)' }, 'DM received');
          // Log DM to rolling history file (used by /chat-history endpoint)
          // Normalize jid to phone@c.us format when available so /chat-history filter matches
          const _dmJid = phone ? `${phone}@c.us` : msg.from;
          appendDMHistory({ jid: _dmJid, phone, fromMe: false, body: msg.body || '', ts: msg.timestamp * 1000, type: msg.type });
          if (phone) {
            const ts = new Date(msg.timestamp * 1000).toISOString();
            await forwardToBabysitterService(phone, msg.body || '', ts);
            logger.info({ component: 'WhatsApp', phone, bodyPreview: msg.body?.substring(0, 30) }, 'Babysitter DM forwarded');
          }
        } catch (e) {
          logger.error({ component: 'WhatsApp', err: e.message }, 'DM routing error');
        }
        return;
      }

      // Only handle group messages
      if (!msg.from.endsWith('@g.us')) return;

      // Skip non-actionable messages before any DB or API calls
      if (SKIP_MSG_TYPES.has(msg.type)) return;
      const msgText = msg.body?.trim() || '';
      const isImageType = msg.type === 'image';
      const isDocumentType = msg.type === 'document';
      const isMediaPassthrough = isImageType || isDocumentType;
      // ISSUE-021: don't drop image/document messages on the short-text check — they may have no body
      if (!isMediaPassthrough && msgText.length < 6 && msg.from !== masterGroupId) return;
      if (!isMediaPassthrough && SKIP_REGEX.test(msgText) && msg.from !== masterGroupId) return;

      const msgId = _ser(msg.id);

      // â"€â"€ Feature 2c: Master group reply handling â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
      if (masterGroupId && msg.from === masterGroupId && msg.hasQuotedMsg) {
        try {
          const quotedMsg = await msg.getQuotedMessage();
          const quotedId = _ser(quotedMsg.id);
          // H1: stanzaId is stable in both directions; fall back to it when the
          // serialized id doesn't match (JID-format differences bit ISSUE-023).
          const quotedStanza = stanzaIdOf(quotedMsg.id);

          // -- Pending group question reply --
          // Check in-memory map, then persistent DB by msg_id, then by stanza_id.
          const groupIdFromMap = pendingGroupQuestions.get(quotedId);
          const groupIdFromDB = !groupIdFromMap
            ? (getPendingGroupQuestion(quotedId) || getPendingGroupQuestionByStanza(quotedStanza))
            : null;
          const pendingGroupId = groupIdFromMap || groupIdFromDB;
          if (pendingGroupId) {
            const relatedTo = msg.body.trim();
            if (relatedTo) {
              setGroupRelatedTo(pendingGroupId, 'monitored');
              setGroupDescription(pendingGroupId, relatedTo);
              pendingGroupQuestions.delete(quotedId);
              deletePendingGroupQuestion(quotedId);
              const groupInfo = getGroup(pendingGroupId);
              const groupName = groupInfo ? groupInfo.name : pendingGroupId;
              logger.info({ component: 'WhatsApp', groupName, context: relatedTo }, 'Group context saved');
              await client.sendMessage(masterGroupId, `✅ עודכן: "${groupName}" — ${relatedTo}`);
              // Scan history for the newly-confirmed monitored group
              try {
                const newGroupChat = await client.getChatById(pendingGroupId);
                if (newGroupChat) await scanGroupHistory(newGroupChat);
              } catch (_) {}
            }
            return;
          }

          // -- Fallback: reply to bot's group question, msg_id/stanza not in map/DB --
          // Recover the exact group name from the ⟦name⟧ delimiter in the quoted
          // question body (H3). Exact-name match only — never guess (ISSUE-023).
          if (quotedMsg.fromMe) {
            const quotedBody = quotedMsg.body || '';
            const groupMatch = quotedBody.match(GROUP_NAME_DELIM);
            if (groupMatch) {
              const groupName = groupMatch[1].trim();
              const allGroups = getDB().prepare('SELECT * FROM groups').all();
              const matchedGroup = allGroups.find(g => g.name === groupName);
              if (matchedGroup) {
                const relatedTo = msg.body.trim();
                if (relatedTo) {
                  setGroupRelatedTo(matchedGroup.id, 'monitored');
                  setGroupDescription(matchedGroup.id, relatedTo);
                  logger.info({ component: 'WhatsApp', groupName: matchedGroup.name, context: relatedTo }, 'Group context saved (delimiter match)');
                  await client.sendMessage(masterGroupId, `✅ עודכן: "${matchedGroup.name}" — ${relatedTo}`);
                  // Scan history for the newly-confirmed monitored group
                  try {
                    const newGroupChat = await client.getChatById(matchedGroup.id);
                    if (newGroupChat) await scanGroupHistory(newGroupChat);
                  } catch (_) {}
                  return;
                }
              } else {
                logger.warn({ component: 'WhatsApp', groupName }, 'Quoted group question names an unknown group — not guessing');
              }
            }
          }

          // -- Follow-up reply --
          const followUp = getFollowUpByBotMsgId(quotedId) || getFollowUpByStanzaId(quotedStanza);
          if (followUp && followUp.status === 'asked') {
            const reply = msg.body.trim();
            const isYes = /^(\u2705|כן|כ|yes|done|ביצעתי|עשיתי|בוצע)$/i.test(reply);
            const isNo = /^(\u274c|לא|ל|no|not yet|טרם)$/i.test(reply);
            if (isYes) {
              updateFollowUpStatus(followUp.id, 'done');
              await client.sendMessage(masterGroupId, '✅ מעולה! רשמתי שביצעת.');
              logger.info({ component: 'WhatsApp', eventTitle: followUp.event_title }, 'Follow-up marked done');
            } else if (isNo) {
              updateFollowUpStatus(followUp.id, 'rescheduling');
              const q = '⏰ בסדר. לאיזה יום ושעה לדחות?';
              await client.sendMessage(masterGroupId, q);
              addToHistory('assistant', q);
            } else {
              // Free-text reply -- treat as rescheduling info
              updateFollowUpStatus(followUp.id, 'rescheduling');
              addToHistory('user', msg.body);
              const { extractFromText } = require('./parser');
              const { addSharedEvent: addEvtFu } = require('./calendar');
              const { events: fuEvents } = await extractFromText(msg.body, masterGroupHistory.slice(-5), null, msg.timestamp ? msg.timestamp * 1000 : null);
              if (fuEvents.length > 0) {
                for (const e of fuEvents) {
                  // P-015 / H1: user-directed reschedule — sanctioned, ungrounded.
                  const gcalEv = await addEvtFu(e, followUp.owner || 'both', CALENDAR_SOURCE_USER);
                  if (gcalEv) { scheduleRemindersForEvent(gcalEv, followUp.owner || 'both'); scheduleFollowUpForEvent(gcalEv, followUp.owner || 'both'); }
                }
                const confirmMsg = '✅ קבעתי מחדש!';
                await client.sendMessage(masterGroupId, confirmMsg);
                addToHistory('assistant', confirmMsg);
              }
            }
            return;
          }

          // P-011: no silent fall-through. A quoted reply reaching here matched no
          // handler (pending group question, delimiter fallback, or follow-up).
          const quotedFromMe = !!quotedMsg.fromMe;
          logger.warn({
            component: 'WhatsApp',
            quotedId,
            stanzaId: quotedStanza,
            quotedFromMe,
            quotedBodyPrefix: (quotedMsg.body || '').slice(0, 40),
            pendingCount: getAllPendingGroupQuestions().length,
          }, 'Quoted reply matched no handler');
          // DM Aviv only when the reply quoted a *bot* message — a reply to a human
          // message matching nothing is normal chatter, not a lost command.
          if (quotedFromMe) await alertUnmatchedReply();
        } catch (err) {
          logger.error({ component: 'WhatsApp', err: err.message || String(err), code: err.code }, 'Error handling master group reply');
        }
      }

      // â"€â"€ Master group command handling â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
      // Any non-fromMe message in the master group (not a pending-question reply) is a command
      if (masterGroupId && msg.from === masterGroupId && !msg.fromMe) {
        if (isMessageProcessed(msgId)) return;
        markMsgProcessed(msgId);
        // Log inbound master group message to dm-history.jsonl for /chat-history context
        try {
          const _gc = await msg.getContact().catch(() => null);
          const _gName = (_gc && (_gc.pushname || _gc.number)) || msg.author || 'Family';
          appendDMHistory({ jid: masterGroupId, fromMe: false, phone: _gName, body: msg.body || '', ts: msg.timestamp * 1000, type: msg.type });
        } catch (_) {}

        // Babysitter onboarding reply detection
        const handled = await handleOnboardingReply(msg.body || '', sendToMasterGroup).catch(() => false);
        if (handled) return;

        // Free-text yes/no fallback for active follow-up (user replied without quoting)
        const freeText = msg.body.trim();
        const freeIsYes = /^(\u2705|כן|כ|yes|done|ביצעתי|עשיתי|בוצע)$/i.test(freeText);
        const freeIsNo  = /^(\u274c|לא|ל|no|not yet|טרם)$/i.test(freeText);
        if (freeIsYes || freeIsNo) {
          try {
            // Time guard: only auto-match a bare 'כן'/'לא' to a follow-up asked in
            // the last 30 minutes. Without this, a stale 'asked' follow-up would
            // hijack an unrelated confirmation (e.g. approving a group to monitor).
            const freshCutoff = Date.now() - 30 * 60 * 1000;
            const activeFollowUp = getDB().prepare(
              "SELECT * FROM follow_ups WHERE status='asked' AND created_at > ? ORDER BY id DESC LIMIT 1"
            ).get(freshCutoff);
            if (activeFollowUp) {
              if (freeIsYes) {
                updateFollowUpStatus(activeFollowUp.id, 'done');
                await client.sendMessage(masterGroupId, '✅ מעולה! רשמתי שביצעת.');
                logger.info({ component: 'WhatsApp', eventTitle: activeFollowUp.event_title }, 'Follow-up (free-text) marked done');
              } else {
                updateFollowUpStatus(activeFollowUp.id, 'rescheduling');
                await client.sendMessage(masterGroupId, '⏰ בסדר. לאיזה יום ושעה לדחות?');
              }
              return;
            } else {
              // Debug: surface when a bare yes/no was NOT matched because the only
              // pending follow-up is older than the 30-minute time guard.
              const staleFollowUp = getDB().prepare(
                "SELECT * FROM follow_ups WHERE status='asked' ORDER BY id DESC LIMIT 1"
              ).get();
              if (staleFollowUp) {
                logger.info({ component: 'WhatsApp', followUpId: staleFollowUp.id, eventTitle: staleFollowUp.event_title, createdAt: staleFollowUp.created_at }, 'Free-text yes/no ignored: pending follow-up is older than 30min time guard');
              }
            }
          } catch (_) {}
        }

        // ── Dismissal command detection ───────────────────────────────────────
        const { DISMISSAL_REGEX, parseDismissal, storeDismissal } = require('./dismissal');
        if (DISMISSAL_REGEX.test(msg.body || '')) {
          try {
            const contact2 = await msg.getContact().catch(() => null);
            const senderName2 = (contact2 && (contact2.pushname || contact2.number)) || 'Family';
            const sentRecent = getDB().prepare(
              'SELECT topic_key, sent_at, message_text FROM sent_messages WHERE sent_at >= ? ORDER BY sent_at ASC'
            ).all(Date.now() - 72 * 3600000);

            const parsed = await parseDismissal(msg.body, sentRecent);
            logger.info({ component: 'Dismissal', parsed }, 'Dismissal parsed');

            if (parsed.is_dismissal) {
              const scopeValue = parsed.matched_topic_key || parsed.scope_hint || null;
              const hours = parsed.duration_hours || 48;
              await storeDismissal(senderName2, parsed.scope_type, scopeValue, hours, msg.body);

              // Also dismiss all currently pending notices that match
              if (parsed.scope_type === 'source_group' && scopeValue) {
                getDB().prepare(
                  "UPDATE notices SET triage_decision='skip', triage_reason='dismissed by user', triaged_at=?, posted_to_master=1 WHERE dismissed=0 AND posted_to_master=0 AND group_name LIKE ?"
                ).run(Date.now(), '%' + scopeValue + '%');
              } else if (parsed.scope_type === 'topic_key' && scopeValue) {
                // Can't easily match by topic_key in notices table — triage will handle on next run
              } else if (parsed.scope_type === 'all') {
                getDB().prepare(
                  "UPDATE notices SET triage_decision='skip', triage_reason='dismissed by user (all)', triaged_at=?, posted_to_master=1 WHERE dismissed=0 AND posted_to_master=0"
                ).run(Date.now());
              }

              const scopeLabel = parsed.scope_type === 'all' ? 'הכל'
                : parsed.scope_type === 'source_group' ? `הקבוצה "${scopeValue || parsed.scope_hint}"`
                : `"${scopeValue || parsed.scope_hint}"`;
              const confirmMsg = `‏🔕 הבנתי — לא אשלח עוד על ${scopeLabel} ב-${hours} השעות הקרובות.`;
              await sendToMasterGroup(confirmMsg);
              logger.info({ component: 'Dismissal' }, 'Confirmed to master group: %s', confirmMsg);
              return;
            }
          } catch (e) {
            logger.error({ component: 'Dismissal', err: e.message }, 'Dismissal error');
            // Fall through to normal command handling
          }
        }
        // ── End dismissal detection ───────────────────────────────────────────

        // ── Group monitoring commands (RC-3 fix) ──────────────────────────────────
        // נטר [group name] — start monitoring
        // התעלם [שם קבוצה] — ignore group
        const _monitorCmd = (msg.body || '').match(/^נטר\s+(.+)$/u);
        if (_monitorCmd) {
          const _gNameM = _monitorCmd[1].trim();
          try {
            const rows = getDB().prepare('SELECT id, name FROM groups WHERE name LIKE ?').all(`%${_gNameM}%`);
            if (rows.length === 0) {
              await client.sendMessage(masterGroupId, `❓ לא מצאתי קבוצה בשם: ${_gNameM}`);
            } else {
              for (const r of rows) setGroupMonitoring(r.id, { monitored: true });
              await client.sendMessage(masterGroupId, `✅ מתחיל לנטר קבוצות שמכילות: ${_gNameM}\n${rows.map(r => `• ${r.name}`).join('\n')}`);
            }
          } catch (_e) { logger.error({ component: 'WhatsApp', err: _e.message }, 'נטר command error'); }
          return;
        }
        const _ignoreCmd = (msg.body || '').match(/^התעלם\s+(.+)$/u);
        if (_ignoreCmd) {
          const _gNameI = _ignoreCmd[1].trim();
          try {
            const rows = getDB().prepare('SELECT id, name FROM groups WHERE name LIKE ?').all(`%${_gNameI}%`);
            if (rows.length === 0) {
              await client.sendMessage(masterGroupId, `❓ לא מצאתי קבוצה בשם: ${_gNameI}`);
            } else {
              for (const r of rows) setGroupMonitoring(r.id, { monitored: false, relatedTo: 'ignored' });
              await client.sendMessage(masterGroupId, `✅ מתעלם מקבוצות שמכילות: ${_gNameI}\n${rows.map(r => `• ${r.name}`).join('\n')}`);
            }
          } catch (_e2) { logger.error({ component: 'WhatsApp', err: _e2.message }, 'התעלם command error'); }
          return;
        }
        // ── End group monitoring commands ─────────────────────────────────────

        await handleMasterGroupCommand(msg);
        return;
      }

      // â"€â"€ Dedup check â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
      if (isMessageProcessed(msgId)) return;
        markMsgProcessed(msgId);

      // â"€â"€ Normal monitored-group handling â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€â"€
      const monitored = await isMonitoredGroup(msg);
      if (monitored) {
        // Always save to DB for context (even media/short messages)
        try {
          const ctxContact = await msg.getContact().catch(() => null);
          let ctxSender = (ctxContact && (ctxContact.pushname || ctxContact.number)) || msg.author || 'unknown';
          let ctxJidRaw = msg.author || msg.from || '';
          let ctxSenderPhone = null;
          let ctxSenderLid = null;
          // P-031: guard against group JID as sender (same as handleGroupMessage).
          // System/announcement messages have msg.author null, so ctxJidRaw falls
          // back to the group JID — never emit that as a sender/phone.
          let ctxRecoveredFromGroupJid = false;
          if (ctxJidRaw.includes('@g.us')) {
            const participant = msg.id?.participant;
            if (participant && !participant.includes('@g.us')) {
              ctxJidRaw = participant;
              ctxRecoveredFromGroupJid = true;
              try {
                const pContact = await msg._client?.getContactById(participant);
                ctxSender = (pContact && (pContact.pushname || pContact.number)) || 'unknown';
              } catch (_) { ctxSender = 'unknown'; }
            } else {
              ctxSender = 'unknown';
              ctxJidRaw = '';
            }
          }
          if (ctxJidRaw.includes('@lid')) {
            ctxSenderLid = ctxJidRaw.split('@')[0];
            try { const resolved = await getPhoneByJid(ctxJidRaw); if (resolved) ctxSenderPhone = resolved.replace(/\D/g, ''); } catch (_) {}
          } else if (ctxRecoveredFromGroupJid) {
            ctxSenderPhone = ctxJidRaw.split('@')[0].replace(/\D/g, '') || null;
          } else if (ctxJidRaw) {
            ctxSenderPhone = (ctxContact?.number || '').replace(/\D/g, '') || null;
          }
          const ctxChat = await msg.getChat().catch(() => null);
          const mediaLabel = { image: '[\u05ea\u05de\u05d5\u05e0\u05d4]', video: '[\u05d5\u05d9\u05d3\u05d0\u05d5]', audio: '[\u05d4\u05e7\u05dc\u05d8\u05d4 \u05e7\u05d5\u05dc\u05d9\u05ea]', document: '[\u05de\u05e1\u05de\u05da]', sticker: '[\u05de\u05d3\u05d1\u05e7\u05d4]', location: '[\u05de\u05d9\u05e7\u05d5\u05dd]' };
          const ctxBody = msg.body && msg.body.trim() ? msg.body : (mediaLabel[msg.type] || '[\u05de\u05d3\u05d9\u05d4]');
          saveMessage({ group_id: (ctxChat && ctxChat.id && _ser(ctxChat.id)) || msg.from, sender: ctxSender, body: ctxBody, timestamp: msg.timestamp * 1000, sender_phone: ctxSenderPhone, sender_lid: ctxSenderLid });
          recordMessagePersisted();
        } catch (_) {}
        // Full parse+act only for substantial text messages, images, or documents
        // (ISSUE-021: images; documents need media extraction for forwarding)
        if ((msgText.length >= 6 && !SKIP_REGEX.test(msgText)) || isMediaPassthrough) {
          await handleGroupMessage(msg, { alreadySaved: true });
        }
      } else if (msg.from !== masterGroupId) {
        // Message from unknown/unmonitored group -- notify master group if new
        try {
          const chat = await msg.getChat();
          if (chat.isGroup) {
            const existing = getGroup(_ser(chat.id));
            if (!existing && masterGroupId) {
              saveGroup(_ser(chat.id), chat.name);
              const question = buildGroupQuestion(chat.name);
              const sentMsg = await client.sendMessage(masterGroupId, question);
              pendingGroupQuestions.set(_ser(sentMsg.id), _ser(chat.id));
              savePendingGroupQuestion(_ser(sentMsg.id), _ser(chat.id), stanzaIdOf(sentMsg.id));
              logger.info({ component: 'WhatsApp', groupName: chat.name }, 'New group detected live');
            }
          }
        } catch (err) {
          logger.error({ component: 'WhatsApp', err: err.message }, 'New group detection error');
        }
      }
    } catch (err) {
      logger.error({ component: 'WhatsApp', err: err.message }, 'message handler error');
    }
  });

  // ── E1: message edits ──
  // A WhatsApp edit updates the stored message body and re-queues it for
  // extraction, so a stale notice can be refreshed from the corrected text.
  // ── D1: Reaction-based feedback ──
  const GOOD_REACTIONS = new Set(['👍', '❤️', '✅', '👏', '💪']);
  const BAD_REACTIONS = new Set(['👎', '❌', '😡', '🤦']);
  const FAMILY_REACTION_PHONES = [config.AVIV_PHONE, config.LIAT_PHONE].map(p => String(p).replace(/\D/g, ''));

  client.on('message_reaction', async ({ emoji, targetStanzaId, targetGroupId, targetFromMe, reactorJid }) => {
    try {
      // Only process reactions on BOT messages from FAMILY members
      if (!targetFromMe) return;
      if (!emoji) return; // reaction removed
      const reactorPhone = (reactorJid || '').split('@')[0];
      if (!FAMILY_REACTION_PHONES.some(p => reactorPhone.includes(p))) return;

      const feedback = GOOD_REACTIONS.has(emoji) ? 'good' : BAD_REACTIONS.has(emoji) ? 'bad' : null;
      if (!feedback) return;

      const { getSentMessageByStanzaId, saveFeedback } = require('./db');
      const sent = getSentMessageByStanzaId(targetStanzaId);
      if (!sent || !sent.source_notice_ids) {
        logger.info({ component: 'WhatsApp', emoji, targetStanzaId }, 'Reaction on bot message but no linked notices');
        return;
      }

      let noticeIds;
      try { noticeIds = JSON.parse(sent.source_notice_ids); } catch (_) { noticeIds = []; }
      if (!Array.isArray(noticeIds) || noticeIds.length === 0) return;

      for (const nid of noticeIds) {
        saveFeedback(nid, feedback, `reaction:${emoji}`);
      }
      logger.info({ component: 'WhatsApp', emoji, feedback, noticeIds, reactor: reactorPhone }, `D1: ${feedback} feedback recorded via reaction`);
    } catch (err) {
      logger.error({ component: 'WhatsApp', err: err.message }, 'message_reaction handler error');
    }
  });

  client.on('message_edit', async ({ stanzaId, groupId, newBody }) => {
    try {
      // Only process edits for monitored groups. isMonitoredGroup expects a
      // msg-like object; give it just enough to run its DB + config-name checks.
      const monitored = await isMonitoredGroup({
        from: groupId,
        getChat: async () => client.getChatById(groupId),
      });
      if (!monitored) return;

      const msgId = updateMessageBodyByStanza(stanzaId, groupId, newBody);
      if (!msgId) {
        logger.info({ component: 'WhatsApp', stanzaId, groupId }, 'Edit for unknown message — ignoring');
        return;
      }

      // updateMessageBodyByStanza already reset pipeline_state='RECEIVED' and
      // processed=0; the next extraction cycle picks the row up.
      logger.info({ component: 'WhatsApp', stanzaId, msgId, preview: newBody.substring(0, 60) }, 'Message edit captured — re-queued for extraction');
    } catch (err) {
      logger.error({ component: 'WhatsApp', err: err.message }, 'message_edit handler error');
    }
  });

  // ── D1: reaction → feedback ──
  // A 👍/👎 from Aviv or Liat on one of the bot's own master-group messages is
  // recorded as feedback on the notice(s) that produced that message. Lightweight
  // by design: emoji lookup + a stanza-id DB read, no LLM calls.
  client.on('message_reaction', async ({ emoji, targetStanzaId, targetGroupId, reactorJid, targetFromMe }) => {
    try {
      // Only reactions on the bot's own messages carry feedback about our output.
      if (!targetFromMe) return;

      const feedback = EMOJI_FEEDBACK[emoji];
      if (!feedback) return; // unmapped emoji (or reaction removed → empty string)

      // Only Aviv / Liat. reactorJid may be a phone JID or a privacy-mode @lid.
      const familyDigits = new Set([config.AVIV_PHONE, config.LIAT_PHONE].map(p => String(p).replace(/\D/g, '')));
      const reactorUser = String(reactorJid || '').split('@')[0].replace(/\D/g, '');
      let isFamily = reactorUser && familyDigits.has(reactorUser);
      if (!isFamily && String(reactorJid || '').endsWith('@lid')) {
        try {
          const phone = await getPhoneByJid(reactorJid);
          if (phone && familyDigits.has(String(phone).replace(/\D/g, ''))) isFamily = true;
        } catch (e) {
          logger.warn({ component: 'WhatsApp', err: e.message, reactorJid }, 'Reaction LID resolution failed');
        }
      }
      if (!isFamily) return;

      if (!targetStanzaId) return;
      const sent = getSentMessageByStanzaId(targetStanzaId);
      if (!sent || !sent.source_notice_ids) {
        logger.info({ component: 'WhatsApp', targetStanzaId, emoji, feedback }, 'Reaction on bot message with no linked notices');
        return;
      }

      let noticeIds;
      try { noticeIds = JSON.parse(sent.source_notice_ids); } catch (_) { return; }
      if (!Array.isArray(noticeIds) || noticeIds.length === 0) return;

      for (const nid of noticeIds) {
        try { saveFeedback(nid, feedback, `reaction:${emoji}`); } catch (e) {
          logger.error({ component: 'WhatsApp', err: e.message, noticeId: nid }, 'saveFeedback failed');
        }
      }
      logger.info({ component: 'WhatsApp', emoji, feedback, noticeIds, sentId: sent.id }, 'Reaction feedback recorded');
    } catch (err) {
      logger.error({ component: 'WhatsApp', err: err.message }, 'message_reaction handler error');
    }
  });

  logger.info({ component: 'WhatsApp' }, 'Initializing client...');
  client.initialize().catch(err => {
    addInitError(err);
    logger.error({ component: 'WhatsApp', err: err.message }, 'initialize failed');
  });

  return client;
}

module.exports = {
  initWhatsApp,
  sendToMasterGroup,
  sendDocumentToChat,
  sendToMasterGroupWithId,
  sendToMasterGroupWithMentions,
  getGroups,
  getHealthState,
};

