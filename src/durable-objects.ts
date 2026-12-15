import { DurableObject } from "cloudflare:workers";
import type { Env, InboxNotifyBody, UserPushConfigRow } from "./types";
import { sendOfflinePush } from "./push-service";

interface RoomUserAttachment {
  uid: string;
  username: string;
  nickname: string;
  avatarColor: string;
  roomId: string;
  roomType: "dm" | "group";
  roomName: string;
  targetId: string;
  appUrl: string;
}

interface ChatMessageRow {
  id: number;
  client_msg_id: string;
  uid: string;
  username: string;
  nickname: string;
  avatar_color: string;
  msg_type: string;
  content: string;
  file_name: string;
  reply_to_id: number | null;
  reply_to_preview: string;
  reply_to_name: string;
  mentions: string;
  is_recalled: number;
  created_at: number;
}

interface CallStateRow {
  id: number;
  caller_uid: string;
  caller_username: string;
  caller_nickname: string;
  caller_color: string;
  call_type: string;
  started_at: number;
  accepted_at: number;
  connected_at: number;
}

// =========================================================================
// 1. ChatRoom: 群聊 / 私聊房间 Durable Object
// =========================================================================
export class ChatRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          client_msg_id TEXT DEFAULT '',
          uid TEXT NOT NULL,
          username TEXT NOT NULL,
          nickname TEXT NOT NULL,
          avatar_color TEXT NOT NULL DEFAULT '#5865F2',
          msg_type TEXT NOT NULL DEFAULT 'text',
          content TEXT NOT NULL,
          file_name TEXT DEFAULT '',
          reply_to_id INTEGER,
          reply_to_preview TEXT DEFAULT '',
          reply_to_name TEXT DEFAULT '',
          mentions TEXT DEFAULT '[]',
          is_recalled INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS read_cursors (
          uid TEXT PRIMARY KEY,
          last_read_id INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS call_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          caller_uid TEXT NOT NULL,
          caller_username TEXT NOT NULL,
          caller_nickname TEXT NOT NULL,
          caller_color TEXT NOT NULL,
          call_type TEXT NOT NULL DEFAULT 'audio',
          started_at INTEGER NOT NULL,
          accepted_at INTEGER NOT NULL DEFAULT 0,
          connected_at INTEGER NOT NULL DEFAULT 0
        );
      `);
      this.purgeExpiredMedia();
    });
  }

  private purgeExpiredMedia() {
    try {
      const thirtyDaysAgo = Date.now() - 30 * 86400 * 1000;
      this.ctx.storage.sql.exec(
        `UPDATE messages
         SET content = '', file_name = '[已超过30天过期清理]'
         WHERE (msg_type = 'image' OR msg_type = 'audio')
           AND created_at < ?
           AND content != ''`,
        thirtyDaysAgo
      );
    } catch {
      // ignore
    }
  }

  private formatCallDuration(ms: number): string {
    const totalSec = Math.max(1, Math.round(ms / 1000));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
    const ss = String(totalSec % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  // 生成并持久化音视频通话记录气泡，并同步双方会话列表摘要
  private async finalizeCallLog(
    roomId: string,
    mode: "reject" | "hangup",
    actorUid: string
  ) {
    const cs = this.ctx.storage.sql
      .exec(`SELECT * FROM call_state WHERE id = 1`)
      .toArray()[0] as unknown as CallStateRow | undefined;

    if (!cs) return;
    this.ctx.storage.sql.exec(`DELETE FROM call_state WHERE id = 1`);

    const isVideo = cs.call_type === "video";
    const prefix = isVideo ? "📹 视频通话" : "📞 语音通话";
    let label = "";

    if (mode === "reject") {
      label = `${prefix}：对方已拒绝`;
    } else if (cs.connected_at > 0) {
      label = `${prefix}时长 ${this.formatCallDuration(Date.now() - cs.connected_at)}`;
    } else if (cs.accepted_at > 0) {
      label = `${prefix}：未接通`;
    } else if (actorUid === cs.caller_uid) {
      label = `${prefix}：已取消`;
    } else {
      label = `${prefix}：未接听`;
    }

    const now = Date.now();
    const inserted = this.ctx.storage.sql
      .exec(
        `INSERT INTO messages (
          client_msg_id, uid, username, nickname, avatar_color,
          msg_type, content, file_name, created_at
        ) VALUES (?, ?, ?, ?, ?, 'call', ?, ?, ?) RETURNING *`,
        "",
        cs.caller_uid,
        cs.caller_username,
        cs.caller_nickname,
        cs.caller_color,
        label,
        cs.call_type,
        now
      )
      .one() as unknown as ChatMessageRow;

    this.broadcast({ event: "message", roomId, data: inserted });

    // 从 dm_uidA_uidB 中推算另一方 UID，同步双方会话列表摘要
    if (roomId.startsWith("dm_")) {
      const parts = roomId.slice(3).split("_");
      const peerId = parts[0] === cs.caller_uid ? parts[1] : parts[0];
      if (peerId) {
        // 从当前连接中提取站点访问链接
        let appUrl = "";
        for (const ws of this.ctx.getWebSockets()) {
          const att = ws.deserializeAttachment() as RoomUserAttachment | null;
          if (att?.appUrl) {
            appUrl = att.appUrl;
            break;
          }
        }

        const fakeSender: RoomUserAttachment = {
          uid: cs.caller_uid,
          username: cs.caller_username,
          nickname: cs.caller_nickname,
          avatarColor: cs.caller_color,
          roomId,
          roomType: "dm",
          roomName: "",
          targetId: peerId,
          appUrl,
        };
        await this.dispatchInboxNotifications(fakeSender, label, now, [], "call");
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1) 内部接口：清空本房间聊天记录
    if (url.pathname === "/internal/clear-history" && request.method === "POST") {
      const roomId = url.searchParams.get("roomId") || "";
      this.ctx.storage.sql.exec(`DELETE FROM messages;`);
      this.ctx.storage.sql.exec(`DELETE FROM read_cursors;`);
      this.broadcast({ event: "history_cleared", roomId });
      return Response.json({ ok: true });
    }

    // 2) 内部接口：分页查询历史消息
    if (url.pathname === "/internal/history") {
      this.purgeExpiredMedia();
      const beforeId = Number(url.searchParams.get("beforeId") || Number.MAX_SAFE_INTEGER);
      const limit = Math.min(Number(url.searchParams.get("limit") || 30), 100);
      const rows = this.ctx.storage.sql
        .exec(`SELECT * FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?`, beforeId, limit)
        .toArray() as unknown as ChatMessageRow[];
      return Response.json({ messages: rows.reverse() });
    }

    // 3) 内部接口：关键词搜索聊天记录
    if (url.pathname === "/internal/search") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return Response.json({ messages: [] });
      const rows = this.ctx.storage.sql
        .exec(
          `SELECT * FROM messages
           WHERE is_recalled = 0 AND msg_type = 'text' AND content LIKE ?
           ORDER BY id DESC LIMIT 30`,
          `%${q}%`
        )
        .toArray() as unknown as ChatMessageRow[];
      return Response.json({ messages: rows });
    }

    // 4) 内部接口：系统通知、踢人/注销断开或外部信令
    if (url.pathname === "/internal/system" && request.method === "POST") {
      const body = (await request.json()) as {
        content?: string;
        kickUid?: string;
        roomId?: string;
        rtcEvent?: Record<string, unknown>;
      };

      if (body.rtcEvent) {
        this.broadcast(body.rtcEvent);
        if (body.rtcEvent.event === "rtc_reject" && typeof body.rtcEvent.roomId === "string") {
          this.ctx.waitUntil(
            this.finalizeCallLog(
              body.rtcEvent.roomId,
              "reject",
              String(body.rtcEvent.fromUid || "")
            )
          );
        }
        return Response.json({ ok: true });
      }

      if (body.content) {
        const now = Date.now();
        const row = this.ctx.storage.sql
          .exec(
            `INSERT INTO messages (uid, username, nickname, avatar_color, msg_type, content, created_at)
             VALUES ('system', 'system', '系统通知', '#747f8d', 'system', ?, ?) RETURNING *`,
            body.content,
            now
          )
          .one();
        this.broadcast({ event: "message", data: row });
      }

      if (body.kickUid) {
        const targetSockets = this.ctx.getWebSockets(body.kickUid);
        for (const ws of targetSockets) {
          try {
            ws.send(JSON.stringify({ event: "kicked", roomId: body.roomId || "" }));
            ws.close(4003, "Removed from room");
          } catch {
            // ignore
          }
        }
        this.broadcastPresence();
      }

      return Response.json({ ok: true });
    }

    // 5) WebSocket 升级连接
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    this.purgeExpiredMedia();
    const uid = url.searchParams.get("uid") || "";
    const username = url.searchParams.get("username") || "";
    const nickname = url.searchParams.get("nickname") || "用户";
    const avatarColor = url.searchParams.get("avatarColor") || "#5865F2";
    const roomId = url.searchParams.get("roomId") || "";
    const roomType = (url.searchParams.get("roomType") || "dm") as "dm" | "group";
    const roomName = url.searchParams.get("roomName") || "聊天室";
    const targetId = url.searchParams.get("targetId") || "";
    const appUrl = url.searchParams.get("appUrl") || "";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, [uid]);
    const attachment: RoomUserAttachment = {
      uid,
      username,
      nickname,
      avatarColor,
      roomId,
      roomType,
      roomName,
      targetId,
      appUrl,
    };
    server.serializeAttachment(attachment);

    const allRows = this.ctx.storage.sql
      .exec(`SELECT * FROM messages ORDER BY id DESC LIMIT 40`)
      .toArray();
    const safeRows = [];
    let totalBytes = 0;
    for (const row of allRows) {
      const rowSize = JSON.stringify(row).length;
      if (safeRows.length > 0 && totalBytes + rowSize > 600_000) {
        break;
      }
      safeRows.push(row);
      totalBytes += rowSize;
    }
    const history = safeRows.reverse();
    const hasMore = allRows.length === 40 || safeRows.length < allRows.length;

    const cursors = this.ctx.storage.sql.exec(`SELECT uid, last_read_id FROM read_cursors`).toArray();

    server.send(
      JSON.stringify({
        event: "history",
        roomId,
        data: history,
        hasMore,
        readCursors: cursors,
      })
    );

    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    const user = ws.deserializeAttachment() as RoomUserAttachment | null;
    if (!user) return;

    let payload: any;
    try {
      payload = JSON.parse(message);
    } catch {
      return;
    }

    if (payload.event === "ping") {
      ws.send(JSON.stringify({ event: "pong" }));
      return;
    }

    // WebRTC 1对1 信令转发 + 通话状态记录
    if (typeof payload.event === "string" && payload.event.startsWith("rtc_")) {
      if (user.roomType !== "dm") return;

      const now = Date.now();
      if (payload.event === "rtc_invite") {
        const callType = payload.callType === "video" ? "video" : "audio";
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO call_state (
            id, caller_uid, caller_username, caller_nickname, caller_color,
            call_type, started_at, accepted_at, connected_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, 0, 0)`,
          user.uid,
          user.username,
          user.nickname,
          user.avatarColor,
          callType,
          now
        );
      } else if (payload.event === "rtc_accept") {
        this.ctx.storage.sql.exec(
          `UPDATE call_state SET accepted_at = ? WHERE id = 1 AND accepted_at = 0`,
          now
        );
      } else if (payload.event === "rtc_connected") {
        this.ctx.storage.sql.exec(
          `UPDATE call_state SET connected_at = ? WHERE id = 1 AND connected_at = 0`,
          now
        );
        return; // rtc_connected 仅用于服务端计时，无需广播给对方
      } else if (payload.event === "rtc_reject") {
        this.ctx.waitUntil(this.finalizeCallLog(user.roomId, "reject", user.uid));
      } else if (payload.event === "rtc_hangup") {
        this.ctx.waitUntil(this.finalizeCallLog(user.roomId, "hangup", user.uid));
      }

      const signalPacket = {
        ...payload,
        roomId: user.roomId,
        fromUid: user.uid,
        fromName: user.nickname,
        avatarColor: user.avatarColor,
      };
      this.broadcast(signalPacket, ws);

      const peerSockets = this.ctx.getWebSockets(user.targetId);
      if (peerSockets.length === 0) {
        if (payload.event === "rtc_invite") {
          const inboxStub = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(user.targetId));
          // 下发来电弹窗信令；若对方信箱完全离线，则在信箱内部触发第三方强提醒，避免写入未读会话记录
          this.ctx.waitUntil(
            inboxStub.fetch("https://internal/push-event", {
              method: "POST",
              body: JSON.stringify({
                event: "incoming_call",
                roomId: user.roomId,
                fromUid: user.uid,
                fromName: user.nickname,
                avatarColor: user.avatarColor,
                callType: payload.callType === "video" ? "video" : "audio",
                toUid: user.targetId,
                appUrl: user.appUrl,
              }),
            })
          );
        } else if (payload.event === "rtc_hangup") {
          const inboxStub = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(user.targetId));
          this.ctx.waitUntil(
            inboxStub.fetch("https://internal/push-event", {
              method: "POST",
              body: JSON.stringify({
                event: "call_ended",
                roomId: user.roomId,
              }),
            })
          );
        }
      }
      return;
    }

    if (payload.event === "typing") {
      this.broadcast(
        {
          event: "typing",
          roomId: user.roomId,
          uid: user.uid,
          nickname: user.nickname,
        },
        ws
      );
      return;
    }

    if (payload.event === "read") {
      const lastReadId = Number(payload.lastReadId || 0);
      if (lastReadId > 0) {
        const now = Date.now();
        this.ctx.storage.sql.exec(
          `INSERT INTO read_cursors (uid, last_read_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             last_read_id = MAX(read_cursors.last_read_id, excluded.last_read_id),
             updated_at = excluded.updated_at`,
          user.uid,
          lastReadId,
          now
        );
        this.broadcast(
          {
            event: "read_receipt",
            roomId: user.roomId,
            uid: user.uid,
            lastReadId,
          },
          ws
        );
      }
      return;
    }

    if (payload.event === "send") {
      if (user.roomType === "group") {
        const member = await this.env.DB.prepare(
          `SELECT role, muted_until FROM group_members WHERE group_id = ? AND user_id = ?`
        )
          .bind(user.targetId, user.uid)
          .first<{ role: string; muted_until: number }>();

        if (!member) {
          ws.send(JSON.stringify({ event: "error", message: "你已不在该群聊中" }));
          return;
        }
        if (member.muted_until > Date.now()) {
          const remainMin = Math.ceil((member.muted_until - Date.now()) / 60000);
          ws.send(JSON.stringify({ event: "error", message: `你已被禁言，剩余约 ${remainMin} 分钟` }));
          return;
        }
      }

      const msgType = ["text", "image", "audio", "file"].includes(payload.msgType) ? payload.msgType : "text";
      const rawContent = String(payload.content || "").trim();
      const isInlineMedia =
        (msgType === "image" && rawContent.startsWith("data:image/")) ||
        (msgType === "audio" && rawContent.startsWith("data:audio/"));
      const maxLen = isInlineMedia ? 300_000 : 5000;
      const content = rawContent.slice(0, maxLen);
      if (!content) return;

      const fileName = String(payload.fileName || "").slice(0, 120);
      const clientMsgId = String(payload.clientMsgId || "").slice(0, 64);
      const mentions: string[] = Array.isArray(payload.mentions) ? payload.mentions.slice(0, 50) : [];

      let replyToId: number | null = null;
      let replyToPreview = "";
      let replyToName = "";
      if (payload.replyToId) {
        const quoted = this.ctx.storage.sql
          .exec(`SELECT id, nickname, msg_type, content, is_recalled FROM messages WHERE id = ?`, Number(payload.replyToId))
          .toArray()[0] as unknown as ChatMessageRow | undefined;
        if (quoted) {
          replyToId = quoted.id;
          replyToName = quoted.nickname;
          if (quoted.is_recalled) {
            replyToPreview = "[原消息已撤回]";
          } else if (quoted.msg_type === "image") {
            replyToPreview = "[图片]";
          } else if (quoted.msg_type === "audio") {
            replyToPreview = "[语音]";
          } else if (quoted.msg_type === "call") {
            replyToPreview = quoted.content.slice(0, 40);
          } else if (quoted.msg_type === "file") {
            replyToPreview = "[文件]";
          } else {
            replyToPreview = quoted.content.slice(0, 60);
          }
        }
      }

      const now = Date.now();
      const inserted = this.ctx.storage.sql
        .exec(
          `INSERT INTO messages (
            client_msg_id, uid, username, nickname, avatar_color,
            msg_type, content, file_name,
            reply_to_id, reply_to_preview, reply_to_name,
            mentions, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          clientMsgId,
          user.uid,
          user.username,
          user.nickname,
          user.avatarColor,
          msgType,
          content,
          fileName,
          replyToId,
          replyToPreview,
          replyToName,
          JSON.stringify(mentions),
          now
        )
        .one() as unknown as ChatMessageRow;

      this.broadcast({ event: "message", roomId: user.roomId, data: inserted });

      this.ctx.storage.sql.exec(
        `INSERT INTO read_cursors (uid, last_read_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET last_read_id = excluded.last_read_id, updated_at = excluded.updated_at`,
        user.uid,
        inserted.id,
        now
      );

      const previewText =
        msgType === "image"
          ? "[图片]"
          : msgType === "audio"
            ? "[语音]"
            : msgType === "file"
              ? `[文件] ${fileName}`
              : content.slice(0, 50);

      this.ctx.waitUntil(this.dispatchInboxNotifications(user, previewText, now, mentions, msgType));
      return;
    }

    if (payload.event === "recall") {
      const msgId = Number(payload.msgId);
      if (!msgId) return;

      const targetMsg = this.ctx.storage.sql
        .exec(`SELECT * FROM messages WHERE id = ?`, msgId)
        .toArray()[0] as unknown as ChatMessageRow | undefined;

      if (!targetMsg || targetMsg.is_recalled === 1 || targetMsg.msg_type === "call") return;

      let canRecall = targetMsg.uid === user.uid && Date.now() - targetMsg.created_at <= 120_000;

      if (!canRecall && user.roomType === "group") {
        const member = await this.env.DB.prepare(
          `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
        )
          .bind(user.targetId, user.uid)
          .first<{ role: string }>();
        if (member && (member.role === "owner" || member.role === "admin")) {
          canRecall = true;
        }
      }

      if (!canRecall) {
        ws.send(JSON.stringify({ event: "error", message: "超过 2 分钟或无权撤回该消息" }));
        return;
      }

      this.ctx.storage.sql.exec(
        `UPDATE messages SET is_recalled = 1, content = '', file_name = '' WHERE id = ?`,
        msgId
      );

      this.broadcast({
        event: "recalled",
        roomId: user.roomId,
        msgId,
        byUid: user.uid,
        byName: user.nickname,
      });
    }
  }

  async webSocketClose() {
    this.broadcastPresence();
  }

  async webSocketError() {
    this.broadcastPresence();
  }

  private broadcastPresence() {
    const sockets = this.ctx.getWebSockets();
    const onlineMap = new Map<string, { uid: string; nickname: string; avatarColor: string }>();
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as RoomUserAttachment | null;
      if (att && att.uid) {
        onlineMap.set(att.uid, {
          uid: att.uid,
          nickname: att.nickname,
          avatarColor: att.avatarColor,
        });
      }
    }
    this.broadcast({
      event: "presence",
      onlineCount: onlineMap.size,
      users: Array.from(onlineMap.values()),
    });
  }

  private broadcast(data: unknown, excludeWs?: WebSocket) {
    const text = JSON.stringify(data);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      try {
        ws.send(text);
      } catch {
        // ignore
      }
    }
  }

  private async dispatchInboxNotifications(
    sender: RoomUserAttachment,
    previewText: string,
    timestamp: number,
    mentions: string[],
    msgType = "text"
  ) {
    const activeUidsInRoom = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as RoomUserAttachment | null;
      if (att?.uid) activeUidsInRoom.add(att.uid);
    }

    if (sender.roomType === "dm") {
      const peerId = sender.targetId;
      const peer = await this.env.DB.prepare(
        `SELECT nickname, avatar_color FROM users WHERE id = ?`
      )
        .bind(peerId)
        .first<{ nickname: string; avatar_color: string }>();

      const tasks: Promise<unknown>[] = [];

      if (peerId !== sender.uid) {
        const inboxStub = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(peerId));
        const body: InboxNotifyBody = {
          roomId: sender.roomId,
          roomType: "dm",
          targetId: sender.uid,
          displayName: sender.nickname,
          avatarColor: sender.avatarColor,
          lastMsg: previewText,
          lastSender: sender.nickname,
          lastTime: timestamp,
          incrementUnread: !activeUidsInRoom.has(peerId),
          isMentioned: false,
          senderId: sender.uid,
          receiverId: peerId,
          msgType,
          appUrl: sender.appUrl,
        };
        tasks.push(
          inboxStub.fetch("https://internal/notify", {
            method: "POST",
            body: JSON.stringify(body),
          })
        );
      }

      const senderInbox = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(sender.uid));
      const senderBody: InboxNotifyBody = {
        roomId: sender.roomId,
        roomType: "dm",
        targetId: peerId,
        displayName: peer?.nickname || sender.roomName,
        avatarColor: peer?.avatar_color || "#5865F2",
        lastMsg: previewText,
        lastSender: sender.nickname,
        lastTime: timestamp,
        incrementUnread: false,
        isMentioned: false,
        senderId: sender.uid,
        receiverId: sender.uid,
        msgType,
        appUrl: sender.appUrl,
      };
      tasks.push(
        senderInbox.fetch("https://internal/notify", {
          method: "POST",
          body: JSON.stringify(senderBody),
        })
      );

      await Promise.allSettled(tasks);
      return;
    }

    const membersRes = await this.env.DB.prepare(
      `SELECT user_id FROM group_members WHERE group_id = ?`
    )
      .bind(sender.targetId)
      .all<{ user_id: string }>();

    const groupInfo = await this.env.DB.prepare(`SELECT name FROM groups WHERE id = ?`)
      .bind(sender.targetId)
      .first<{ name: string }>();

    const groupName = groupInfo?.name || sender.roomName;
    const mentionAll = mentions.includes("all");

    const tasks = membersRes.results.map((m) => {
      const uid = m.user_id;
      const isSender = uid === sender.uid;
      const inRoom = activeUidsInRoom.has(uid);
      const isMentioned = !isSender && !inRoom && (mentionAll || mentions.includes(uid));

      const inboxStub = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(uid));
      const body: InboxNotifyBody = {
        roomId: sender.roomId,
        roomType: "group",
        targetId: sender.targetId,
        displayName: groupName,
        avatarColor: "#3BA55C",
        lastMsg: previewText,
        lastSender: sender.nickname,
        lastTime: timestamp,
        incrementUnread: !isSender && !inRoom,
        isMentioned,
        senderId: sender.uid,
        receiverId: uid,
        msgType,
        appUrl: sender.appUrl,
      };
      return inboxStub.fetch("https://internal/notify", {
        method: "POST",
        body: JSON.stringify(body),
      });
    });

    await Promise.allSettled(tasks);
  }
}

// =========================================================================
// 2. UserInbox: 用户全局信箱 Durable Object
// =========================================================================
export class UserInbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          room_id TEXT PRIMARY KEY,
          room_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          avatar_color TEXT NOT NULL DEFAULT '#5865F2',
          last_msg TEXT NOT NULL DEFAULT '',
          last_sender TEXT NOT NULL DEFAULT '',
          last_time INTEGER NOT NULL DEFAULT 0,
          unread_count INTEGER NOT NULL DEFAULT 0,
          mention_count INTEGER NOT NULL DEFAULT 0,
          is_pinned INTEGER NOT NULL DEFAULT 0
        );
      `);
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE conversations ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0`);
      } catch {
        // ignore
      }
    });
  }

  private async triggerOfflinePush(receiverUid: string, body: InboxNotifyBody) {
    try {
      const pushConfig = await this.env.DB.prepare(
        `SELECT * FROM user_push_configs WHERE user_id = ?`
      )
        .bind(receiverUid)
        .first<UserPushConfigRow>();

      if (!pushConfig || pushConfig.enabled !== 1) {
        return;
      }

      await sendOfflinePush(pushConfig.channel, pushConfig.config_json, {
        roomName: body.displayName,
        senderNickname: body.lastSender,
        msgType: body.msgType || "text",
        linkUrl: body.appUrl || "",
      });
    } catch {
      // 离线推送异常不阻断信箱核心流程
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/destroy" && request.method === "POST") {
      this.ctx.storage.sql.exec(`DELETE FROM conversations;`);
      this.broadcast({ event: "account_deleted" });
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(4001, "Account deleted");
        } catch {
          // ignore
        }
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/notify" && request.method === "POST") {
      const body = (await request.json()) as InboxNotifyBody;
      const addUnread = body.incrementUnread ? 1 : 0;
      const addMention = body.isMentioned ? 1 : 0;

      // 1. 检查会话此前未读数（用于严格频率保护：只推送第 1 条消息）
      const existing = this.ctx.storage.sql
        .exec(`SELECT unread_count FROM conversations WHERE room_id = ?`, body.roomId)
        .toArray()[0] as { unread_count: number } | undefined;

      const previousUnread = existing ? existing.unread_count : 0;
      const isFirstUnread = previousUnread === 0; // 此前未读为 0，本次是第一条新消息
      const isUserOffline = this.ctx.getWebSockets().length === 0; // 用户没有任何网页连接在线

      // 2. 更新或插入会话列表记录
      const updated = this.ctx.storage.sql
        .exec(
          `INSERT INTO conversations (
            room_id, room_type, target_id, display_name, avatar_color,
            last_msg, last_sender, last_time, unread_count, mention_count, is_pinned
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(room_id) DO UPDATE SET
            display_name = excluded.display_name,
            avatar_color = excluded.avatar_color,
            last_msg = excluded.last_msg,
            last_sender = excluded.last_sender,
            last_time = excluded.last_time,
            unread_count = conversations.unread_count + ?,
            mention_count = conversations.mention_count + ?
          RETURNING *`,
          body.roomId,
          body.roomType,
          body.targetId,
          body.displayName,
          body.avatarColor,
          body.lastMsg,
          body.lastSender,
          body.lastTime,
          addUnread,
          addMention,
          addUnread,
          addMention
        )
        .one();

      // 3. 在线 WebSocket 广播
      this.broadcast({
        event: "conversation_update",
        data: updated,
        playSound: body.incrementUnread,
        isMentioned: body.isMentioned,
        senderName: body.lastSender,
      });

      // 4. 【频率保护核心】：仅当用户完全离线 + 需要累加未读 + 是该会话首条未读消息时，才发起外部第三方推送
      if (isUserOffline && body.incrementUnread && isFirstUnread && body.receiverId) {
        this.ctx.waitUntil(this.triggerOfflinePush(body.receiverId, body));
      }

      return Response.json({ ok: true });
    }

    if (url.pathname === "/toggle-pin" && request.method === "POST") {
      const body = (await request.json()) as {
        roomId?: string;
        roomType?: string;
        targetId?: string;
        displayName?: string;
        avatarColor?: string;
      };
      if (!body.roomId) return Response.json({ error: "Missing roomId" }, { status: 400 });

      const existing = this.ctx.storage.sql
        .exec(`SELECT is_pinned FROM conversations WHERE room_id = ?`, body.roomId)
        .toArray()[0] as { is_pinned: number } | undefined;

      const nextPinned = existing ? (existing.is_pinned ? 0 : 1) : 1;

      const row = this.ctx.storage.sql
        .exec(
          `INSERT INTO conversations (
            room_id, room_type, target_id, display_name, avatar_color,
            last_msg, last_sender, last_time, unread_count, mention_count, is_pinned
          ) VALUES (?, ?, ?, ?, ?, '', '', ?, 0, 0, ?)
          ON CONFLICT(room_id) DO UPDATE SET is_pinned = excluded.is_pinned
          RETURNING *`,
          body.roomId,
          body.roomType || "dm",
          body.targetId || "",
          body.displayName || "会话",
          body.avatarColor || "#5865F2",
          Date.now(),
          nextPinned
        )
        .one();

      this.broadcast({
        event: "conversation_pinned",
        data: row,
      });

      return Response.json({ ok: true, isPinned: nextPinned === 1 });
    }

    if (url.pathname === "/remove-conversation" && request.method === "POST") {
      const body = (await request.json()) as { roomId?: string };
      if (body.roomId) {
        this.ctx.storage.sql.exec(`DELETE FROM conversations WHERE room_id = ?`, body.roomId);
        this.broadcast({
          event: "conversation_removed",
          roomId: body.roomId,
        });
      }
      return Response.json({ ok: true });
    }

    if (url.pathname === "/push-event" && request.method === "POST") {
      const payload = (await request.json()) as any;
      this.broadcast(payload);

      // 来电时如果用户完全离线，直接触发第三方推送，不落会话未读记录
      if (
        payload.event === "incoming_call" &&
        this.ctx.getWebSockets().length === 0 &&
        payload.toUid
      ) {
        this.ctx.waitUntil(
          this.triggerOfflinePush(payload.toUid, {
            roomId: payload.roomId,
            roomType: "dm",
            targetId: payload.fromUid,
            displayName: payload.fromName,
            avatarColor: payload.avatarColor,
            lastMsg: payload.callType === "video" ? "[视频通话]" : "[语音通话]",
            lastSender: payload.fromName,
            lastTime: Date.now(),
            incrementUnread: false,
            isMentioned: false,
            senderId: payload.fromUid,
            receiverId: payload.toUid,
            msgType: "call",
            appUrl: payload.appUrl || "",
          })
        );
      }

      return Response.json({ ok: true });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);

    const conversations = this.ctx.storage.sql
      .exec(`SELECT * FROM conversations ORDER BY is_pinned DESC, last_time DESC`)
      .toArray();

    server.send(
      JSON.stringify({
        event: "inbox_init",
        conversations,
      })
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;

    let payload: any;
    try {
      payload = JSON.parse(message);
    } catch {
      return;
    }

    if (payload.event === "ping") {
      ws.send(JSON.stringify({ event: "pong" }));
      return;
    }

    if (payload.event === "mark_read" && payload.roomId) {
      this.ctx.storage.sql.exec(
        `UPDATE conversations SET unread_count = 0, mention_count = 0 WHERE room_id = ?`,
        String(payload.roomId)
      );
      this.broadcast({
        event: "unread_cleared",
        roomId: String(payload.roomId),
      });
    }
  }

  private broadcast(data: unknown) {
    const text = JSON.stringify(data);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // ignore
      }
    }
  }
}
