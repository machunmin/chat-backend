import type { Env, JWTPayload, PushChannel, UserPushConfigRow } from "./types";
import { testPushChannel } from "./push-service";
import {
  errorResponse,
  fetchFromGitHub,
  generateAppIconPng,
  hashPassword,
  jsonResponse,
  makeDmRoomId,
  makeGroupRoomId,
  signJWT,
  verifyJWT,
  verifyPassword,
} from "./utils";

// 必须导出 Durable Objects 类供 Wrangler 绑定
export { ChatRoom, UserInbox } from "./durable-objects";

const AVATAR_COLORS = [
  "#5865F2", "#3BA55C", "#FAA61A", "#ED4245",
  "#EB459E", "#00AFF4", "#9B59B6", "#1ABC9C",
];

const VALID_PUSH_CHANNELS: PushChannel[] = [
  "pushplus", "serverchan", "dingtalk", "wecom",
  "feishu", "discord", "telegram", "bark", "webhook", "email"
];

function generateInviteCode(length = 8): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let code = "";
  for (let i = 0; i < length; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

async function authenticate(request: Request, env: Env): Promise<JWTPayload | null> {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return verifyJWT(authHeader.slice(7).trim(), env);
  }
  const url = new URL(request.url);
  const queryToken = url.searchParams.get("token");
  if (queryToken) {
    return verifyJWT(queryToken, env);
  }
  return null;
}

async function pushInboxEvent(env: Env, uid: string, payload: unknown) {
  const stub = env.USER_INBOX.get(env.USER_INBOX.idFromName(uid));
  await stub.fetch("https://internal/push-event", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

async function removeInboxConversation(env: Env, uid: string, roomId: string) {
  const stub = env.USER_INBOX.get(env.USER_INBOX.idFromName(uid));
  await stub.fetch("https://internal/remove-conversation", {
    method: "POST",
    body: JSON.stringify({ roomId }),
  });
}

async function checkRoomPermission(
  env: Env,
  uid: string,
  roomId: string
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (roomId.startsWith("dm_")) {
    const parts = roomId.slice(3).split("_");
    if (!parts.includes(uid)) {
      return { ok: false, status: 403, message: "无权访问该私聊" };
    }
    const peerId = parts[0] === uid ? parts[1] : parts[0];
    const friendship = await env.DB.prepare(
      `SELECT status FROM friendships
       WHERE ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))
         AND status = 'accepted'`
    )
      .bind(uid, peerId, peerId, uid)
      .first();
    if (!friendship) {
      return { ok: false, status: 403, message: "对方已不是你的好友" };
    }
    return { ok: true };
  }
  if (roomId.startsWith("group_")) {
    const groupId = roomId.slice(6);
    const member = await env.DB.prepare(
      `SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?`
    )
      .bind(groupId, uid)
      .first();
    if (!member) {
      return { ok: false, status: 403, message: "你已不在该群聊中" };
    }
    return { ok: true };
  }
  return { ok: false, status: 400, message: "Invalid roomId" };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;

      // =====================================================================
      // 0. PWA 桌面应用图标 (/icon-192.png, /icon-512.png)
      // =====================================================================
      if (method === "GET" && (path === "/icon-192.png" || path === "/icon-512.png")) {
        const size = path === "/icon-512.png" ? 512 : 192;
        const png = await generateAppIconPng(size);
        return new Response(png.buffer as ArrayBuffer, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=86400",
          },
        });
      }

      // =====================================================================
      // 1. WebSocket 网关：个人信箱 (/ws/inbox) 与 聊天房间 (/ws/room)
      // =====================================================================
      if (path === "/ws/inbox") {
        const user = await authenticate(request, env);
        if (!user) return errorResponse("Unauthorized", 401);
        const stub = env.USER_INBOX.get(env.USER_INBOX.idFromName(user.uid));
        return stub.fetch(request);
      }

      if (path === "/ws/room") {
        const user = await authenticate(request, env);
        if (!user) return errorResponse("Unauthorized", 401);

        const type = url.searchParams.get("type");
        const target = url.searchParams.get("target");
        if (!type || !target) return errorResponse("Missing type or target", 400);

        let roomId = "";
        let roomName = "";

        if (type === "dm") {
          const friend = await env.DB.prepare(
            `SELECT u.id, u.nickname, f.status
             FROM users u
             LEFT JOIN friendships f ON (
               (f.requester_id = ? AND f.addressee_id = u.id) OR
               (f.requester_id = u.id AND f.addressee_id = ?)
             )
             WHERE u.id = ?`
          )
            .bind(user.uid, user.uid, target)
            .first<{ id: string; nickname: string; status: string | null }>();

          if (!friend) return errorResponse("用户不存在", 404);
          if (friend.status !== "accepted") {
            return errorResponse("请先添加对方为好友后再发起私聊", 403);
          }

          roomId = makeDmRoomId(user.uid, target);
          roomName = friend.nickname;
        } else if (type === "group") {
          const membership = await env.DB.prepare(
            `SELECT g.name FROM group_members gm
             JOIN groups g ON g.id = gm.group_id
             WHERE gm.group_id = ? AND gm.user_id = ?`
          )
            .bind(target, user.uid)
            .first<{ name: string }>();

          if (!membership) return errorResponse("你不是该群成员", 403);
          roomId = makeGroupRoomId(target);
          roomName = membership.name;
        } else {
          return errorResponse("Invalid room type", 400);
        }

        const doUrl = new URL(request.url);
        doUrl.searchParams.set("uid", user.uid);
        doUrl.searchParams.set("username", user.username);
        doUrl.searchParams.set("nickname", user.nickname);
        doUrl.searchParams.set("avatarColor", user.avatarColor);
        doUrl.searchParams.set("roomId", roomId);
        doUrl.searchParams.set("roomType", type);
        doUrl.searchParams.set("roomName", roomName);
        doUrl.searchParams.set("targetId", target);

        const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
        return stub.fetch(new Request(doUrl.toString(), request));
      }

      // =====================================================================
      // 2. 认证接口 (/api/auth/*)
      // =====================================================================
      if (path === "/api/auth/config" && method === "GET") {
        const requireInviteCode = Boolean(env.REGISTER_CODE && env.REGISTER_CODE.trim().length > 0);
        return jsonResponse({ requireInviteCode });
      }

      if (path === "/api/auth/register" && method === "POST") {
        const body = (await request.json()) as {
          username?: string;
          nickname?: string;
          password?: string;
          inviteCode?: string;
        };

        const requiredCode = (env.REGISTER_CODE || "").trim();
        if (requiredCode && String(body.inviteCode || "").trim() !== requiredCode) {
          return errorResponse("注册邀请码错误或未填写", 403);
        }

        const username = String(body.username || "").trim().toLowerCase();
        const nickname = String(body.nickname || "").trim();
        const password = String(body.password || "");

        if (!/^[a-z0-9_]{3,20}$/.test(username)) {
          return errorResponse("用户名需为 3~20 位字母、数字或下划线");
        }
        if (nickname.length < 1 || nickname.length > 24) {
          return errorResponse("昵称长度需为 1~24 个字符");
        }
        if (password.length < 6) {
          return errorResponse("密码长度至少 6 位");
        }

        const exists = await env.DB.prepare(`SELECT id FROM users WHERE username = ?`)
          .bind(username)
          .first();
        if (exists) return errorResponse("该用户名已被注册", 409);

        const uid = crypto.randomUUID();
        const passwordHash = await hashPassword(password);
        const avatarColor = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
        const now = Date.now();

        await env.DB.prepare(
          `INSERT INTO users (id, username, nickname, password_hash, avatar_color, avatar_url, created_at)
           VALUES (?, ?, ?, ?, ?, '', ?)`
        )
          .bind(uid, username, nickname, passwordHash, avatarColor, now)
          .run();

        const token = await signJWT({ uid, username, nickname, avatarColor }, env);
        return jsonResponse({
          token,
          user: { uid, username, nickname, avatarColor, avatarUrl: "" },
        });
      }

      if (path === "/api/auth/login" && method === "POST") {
        const body = (await request.json()) as { username?: string; password?: string };
        const username = String(body.username || "").trim().toLowerCase();
        const password = String(body.password || "");

        const user = await env.DB.prepare(
          `SELECT id, username, nickname, password_hash, avatar_color, avatar_url FROM users WHERE username = ?`
        )
          .bind(username)
          .first<{
            id: string;
            username: string;
            nickname: string;
            password_hash: string;
            avatar_color: string;
            avatar_url: string | null;
          }>();

        if (!user || !(await verifyPassword(password, user.password_hash))) {
          return errorResponse("用户名或密码错误", 401);
        }

        const token = await signJWT(
          {
            uid: user.id,
            username: user.username,
            nickname: user.nickname,
            avatarColor: user.avatar_color,
          },
          env
        );

        return jsonResponse({
          token,
          user: {
            uid: user.id,
            username: user.username,
            nickname: user.nickname,
            avatarColor: user.avatar_color,
            avatarUrl: user.avatar_url || "",
          },
        });
      }

      // 以下 /api/* 接口均需要登录鉴权
      if (path.startsWith("/api/")) {
        const currentUser = await authenticate(request, env);
        if (!currentUser) return errorResponse("请先登录", 401);

        if (path === "/api/auth/me" && method === "GET") {
          const fresh = await env.DB.prepare(
            `SELECT id, username, nickname, avatar_color, avatar_url FROM users WHERE id = ?`
          )
            .bind(currentUser.uid)
            .first<{
              id: string;
              username: string;
              nickname: string;
              avatar_color: string;
              avatar_url: string | null;
            }>();
          if (!fresh) return errorResponse("用户不存在", 401);
          return jsonResponse({
            user: {
              uid: fresh.id,
              username: fresh.username,
              nickname: fresh.nickname,
              avatarColor: fresh.avatar_color,
              avatarUrl: fresh.avatar_url || "",
            },
          });
        }

        if (path === "/api/auth/profile" && method === "POST") {
          const body = (await request.json()) as {
            nickname?: string;
            avatarColor?: string;
            avatarUrl?: string;
          };
          const nickname = String(body.nickname || "").trim();
          if (nickname.length < 1 || nickname.length > 24) {
            return errorResponse("昵称长度需为 1~24 个字符");
          }
          const avatarColor = /^#[0-9a-fA-F]{6}$/.test(String(body.avatarColor || ""))
            ? String(body.avatarColor)
            : currentUser.avatarColor;
          const avatarUrl = String(body.avatarUrl || "").trim();
          if (avatarUrl && (!avatarUrl.startsWith("data:image/") || avatarUrl.length > 150_000)) {
            return errorResponse("头像图片格式无效或体积过大");
          }

          await env.DB.prepare(
            `UPDATE users SET nickname = ?, avatar_color = ?, avatar_url = ? WHERE id = ?`
          )
            .bind(nickname, avatarColor, avatarUrl, currentUser.uid)
            .run();

          const token = await signJWT(
            {
              uid: currentUser.uid,
              username: currentUser.username,
              nickname,
              avatarColor,
            },
            env
          );

          return jsonResponse({
            token,
            user: {
              uid: currentUser.uid,
              username: currentUser.username,
              nickname,
              avatarColor,
              avatarUrl,
            },
          });
        }

        // ===================================================================
        // 2.1 用户离线第三方推送设置接口 (/api/push/*)
        // ===================================================================
        if (path === "/api/push/config" && method === "GET") {
          const row = await env.DB.prepare(
            `SELECT enabled, channel, config_json FROM user_push_configs WHERE user_id = ?`
          )
            .bind(currentUser.uid)
            .first<{ enabled: number; channel: PushChannel; config_json: string }>();

          if (!row) {
            return jsonResponse({
              enabled: 0,
              channel: "bark",
              config: {},
            });
          }

          let config = {};
          try {
            config = JSON.parse(row.config_json);
          } catch {
            // ignore
          }

          return jsonResponse({
            enabled: Boolean(row.enabled),
            channel: row.channel,
            config,
          });
        }

        if (path === "/api/push/config" && method === "POST") {
          const body = (await request.json()) as {
            enabled?: boolean;
            channel?: PushChannel;
            config?: unknown;
          };

          const enabled = body.enabled ? 1 : 0;
          const channel = (body.channel || "bark") as PushChannel;
          if (!VALID_PUSH_CHANNELS.includes(channel)) {
            return errorResponse("不支持的推送渠道类型");
          }

          const configJson = JSON.stringify(body.config || {});
          const now = Date.now();

          await env.DB.prepare(
            `INSERT INTO user_push_configs (user_id, enabled, channel, config_json, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
               enabled = excluded.enabled,
               channel = excluded.channel,
               config_json = excluded.config_json,
               updated_at = excluded.updated_at`
          )
            .bind(currentUser.uid, enabled, channel, configJson, now)
            .run();

          return jsonResponse({ ok: true, message: "推送设置已保存" });
        }

        if (path === "/api/push/test" && method === "POST") {
          const body = (await request.json()) as {
            channel?: PushChannel;
            config?: unknown;
          };

          const channel = (body.channel || "bark") as PushChannel;
          if (!VALID_PUSH_CHANNELS.includes(channel)) {
            return errorResponse("不支持的推送渠道类型");
          }

          const testResult = await testPushChannel(channel, body.config || {});
          if (!testResult.success) {
            return errorResponse(`测试推送失败：${testResult.error || "未知原因"}`);
          }

          return jsonResponse({ ok: true, message: "测试推送已发出，请在对应应用中查收！" });
        }

        // 永久注销账号 (POST /api/auth/delete-account)
        if (path === "/api/auth/delete-account" && method === "POST") {
          const body = (await request.json()) as { password?: string };
          const password = String(body.password || "");
          if (!password) {
            return errorResponse("请输入当前密码确认注销", 400);
          }

          const userRow = await env.DB.prepare(
            `SELECT id, nickname, password_hash FROM users WHERE id = ?`
          )
            .bind(currentUser.uid)
            .first<{ id: string; nickname: string; password_hash: string }>();

          if (!userRow || !(await verifyPassword(password, userRow.password_hash))) {
            return errorResponse("当前密码错误，无法注销账号", 400);
          }

          const friendshipsRes = await env.DB.prepare(
            `SELECT requester_id, addressee_id, status FROM friendships
             WHERE requester_id = ? OR addressee_id = ?`
          )
            .bind(currentUser.uid, currentUser.uid)
            .all<{ requester_id: string; addressee_id: string; status: string }>();

          const groupsRes = await env.DB.prepare(
            `SELECT group_id, role FROM group_members WHERE user_id = ?`
          )
            .bind(currentUser.uid)
            .all<{ group_id: string; role: string }>();

          const doTasks: Promise<unknown>[] = [];

          // 1) 退出并处理自己加入/创建的群聊
          for (const gm of groupsRes.results) {
            await env.DB.prepare(
              `DELETE FROM group_members WHERE group_id = ? AND user_id = ?`
            )
              .bind(gm.group_id, currentUser.uid)
              .run();

            let noticeText = `${userRow.nickname} 已注销账号并退出群聊`;
            if (gm.role === "owner") {
              const nextOwner = await env.DB.prepare(
                `SELECT user_id FROM group_members WHERE group_id = ? ORDER BY joined_at ASC LIMIT 1`
              )
                .bind(gm.group_id)
                .first<{ user_id: string }>();

              if (nextOwner) {
                await env.DB.batch([
                  env.DB.prepare(`UPDATE groups SET owner_id = ? WHERE id = ?`).bind(
                    nextOwner.user_id,
                    gm.group_id
                  ),
                  env.DB.prepare(
                    `UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?`
                  ).bind(gm.group_id, nextOwner.user_id),
                ]);
                noticeText = `${userRow.nickname} 已注销账号，群主已自动转让`;
              } else {
                await env.DB.prepare(`DELETE FROM groups WHERE id = ?`).bind(gm.group_id).run();
              }
            }

            const gRoomId = makeGroupRoomId(gm.group_id);
            const gStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(gRoomId));
            doTasks.push(
              gStub.fetch("https://internal/internal/system", {
                method: "POST",
                body: JSON.stringify({
                  content: noticeText,
                  kickUid: currentUser.uid,
                  roomId: gRoomId,
                }),
              })
            );
          }

          // 2) 删除全部好友关系、推送配置与 D1 用户记录
          await env.DB.batch([
            env.DB.prepare(
              `DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?`
            ).bind(currentUser.uid, currentUser.uid),
            env.DB.prepare(`DELETE FROM user_push_configs WHERE user_id = ?`).bind(currentUser.uid),
            env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(currentUser.uid),
          ]);

          // 3) 通知好友清理会话卡片，并销毁自己的 UserInbox
          for (const f of friendshipsRes.results) {
            const peerUid = f.requester_id === currentUser.uid ? f.addressee_id : f.requester_id;
            doTasks.push(pushInboxEvent(env, peerUid, { event: "friend_refresh" }));
            if (f.status === "accepted") {
              const dmRoomId = makeDmRoomId(currentUser.uid, peerUid);
              doTasks.push(removeInboxConversation(env, peerUid, dmRoomId));
              const dmStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(dmRoomId));
              doTasks.push(
                dmStub.fetch("https://internal/internal/system", {
                  method: "POST",
                  body: JSON.stringify({
                    kickUid: currentUser.uid,
                    roomId: dmRoomId,
                  }),
                })
              );
            }
          }

          const myInboxStub = env.USER_INBOX.get(env.USER_INBOX.idFromName(currentUser.uid));
          doTasks.push(myInboxStub.fetch("https://internal/destroy", { method: "POST" }));

          ctx.waitUntil(Promise.allSettled(doTasks));
          return jsonResponse({ ok: true });
        }

        if (path === "/api/rtc/ice" && method === "GET") {
          const fallbackIce = [
            { urls: "stun:stun.l.google.com:19302" },
            { urls: "stun:stun.cloudflare.com:3478" },
          ];
          const turnixToken = (env.TURNIX_TOKEN || "").trim();
          if (!turnixToken) {
            return jsonResponse({ iceServers: fallbackIce, hasTurn: false });
          }

          try {
            const clientIp = request.headers.get("CF-Connecting-IP") || "";
            const reqHeaders: HeadersInit = {
              "Authorization": `Bearer ${turnixToken}`,
              "Content-Type": "application/json",
            };
            if (clientIp) {
              reqHeaders["X-TURN-CLIENT-IP"] = clientIp;
            }

            const turnixRes = await fetch("https://turnix.io/api/v1/credentials/ice", {
              method: "POST",
              headers: reqHeaders,
              body: JSON.stringify({ ttl: 3600 }),
            });

            if (turnixRes.ok) {
              const turnixData = (await turnixRes.json()) as { iceServers?: unknown[] };
              if (Array.isArray(turnixData.iceServers) && turnixData.iceServers.length > 0) {
                return jsonResponse({ iceServers: turnixData.iceServers, hasTurn: true });
              }
            }
          } catch {
            // 降级使用 STUN
          }

          return jsonResponse({ iceServers: fallbackIce, hasTurn: false });
        }

        if (path === "/api/rtc/reject" && method === "POST") {
          const body = (await request.json()) as { roomId?: string };
          const roomId = String(body.roomId || "");
          if (!roomId.startsWith("dm_")) return errorResponse("Invalid roomId", 400);
          const perm = await checkRoomPermission(env, currentUser.uid, roomId);
          if (!perm.ok) return errorResponse(perm.message, perm.status);

          const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
          await stub.fetch("https://internal/internal/system", {
            method: "POST",
            body: JSON.stringify({
              rtcEvent: {
                event: "rtc_reject",
                roomId,
                fromUid: currentUser.uid,
                fromName: currentUser.nickname,
              },
            }),
          });
          return jsonResponse({ ok: true });
        }

        const pinConvMatch = path.match(/^\/api\/conversations\/([^/]+)\/pin$/);
        if (pinConvMatch && method === "POST") {
          const roomId = decodeURIComponent(pinConvMatch[1]);
          const body = (await request.json()) as {
            roomType?: string;
            targetId?: string;
            displayName?: string;
            avatarColor?: string;
          };
          const stub = env.USER_INBOX.get(env.USER_INBOX.idFromName(currentUser.uid));
          return stub.fetch("https://internal/toggle-pin", {
            method: "POST",
            body: JSON.stringify({ roomId, ...body }),
          });
        }

        const delConvMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
        if (delConvMatch && method === "DELETE") {
          const roomId = decodeURIComponent(delConvMatch[1]);
          await removeInboxConversation(env, currentUser.uid, roomId);
          return jsonResponse({ ok: true });
        }

        // ===================================================================
        // 3. 房间历史消息查询、搜索 & 一键清空聊天记录
        // ===================================================================
        const clearMatch = path.match(/^\/api\/rooms\/([^/]+)\/clear$/);
        if (clearMatch && method === "POST") {
          const roomId = decodeURIComponent(clearMatch[1]);
          const perm = await checkRoomPermission(env, currentUser.uid, roomId);
          if (!perm.ok) return errorResponse(perm.message, perm.status);

          if (roomId.startsWith("group_")) {
            const groupId = roomId.slice(6);
            const member = await env.DB.prepare(
              `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
            )
              .bind(groupId, currentUser.uid)
              .first<{ role: string }>();
            if (!member || (member.role !== "owner" && member.role !== "admin")) {
              return errorResponse("仅群主或管理员可清空群聊天记录", 403);
            }
          }

          const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
          return stub.fetch(
            `https://internal/internal/clear-history?roomId=${encodeURIComponent(roomId)}`,
            { method: "POST" }
          );
        }

        const historyMatch = path.match(/^\/api\/rooms\/([^/]+)\/history$/);
        if (historyMatch && method === "GET") {
          const roomId = decodeURIComponent(historyMatch[1]);
          const perm = await checkRoomPermission(env, currentUser.uid, roomId);
          if (!perm.ok) return errorResponse(perm.message, perm.status);

          const beforeId = url.searchParams.get("beforeId") || "";
          const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
          return stub.fetch(
            `https://internal/internal/history?beforeId=${encodeURIComponent(beforeId)}&limit=30`
          );
        }

        const searchMatch = path.match(/^\/api\/rooms\/([^/]+)\/search$/);
        if (searchMatch && method === "GET") {
          const roomId = decodeURIComponent(searchMatch[1]);
          const perm = await checkRoomPermission(env, currentUser.uid, roomId);
          if (!perm.ok) return errorResponse(perm.message, perm.status);

          const q = url.searchParams.get("q") || "";
          const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
          return stub.fetch(
            `https://internal/internal/search?q=${encodeURIComponent(q)}`
          );
        }

        // ===================================================================
        // 4. 搜索用户 & 好友系统 (/api/users/*, /api/friends*)
        // ===================================================================
        if (path === "/api/users/search" && method === "GET") {
          const q = (url.searchParams.get("q") || "").trim().toLowerCase();
          if (!q) return jsonResponse({ users: [] });

          const rows = await env.DB.prepare(
            `SELECT id, username, nickname, avatar_color, avatar_url FROM users
             WHERE id != ? AND (LOWER(username) LIKE ? OR LOWER(nickname) LIKE ?)
             LIMIT 20`
          )
            .bind(currentUser.uid, `%${q}%`, `%${q}%`)
            .all();

          return jsonResponse({ users: rows.results });
        }

        if (path === "/api/friends" && method === "GET") {
          const accepted = await env.DB.prepare(
            `SELECT u.id AS uid, u.username, u.nickname, u.avatar_color AS avatarColor, u.avatar_url AS avatarUrl
             FROM friendships f
             JOIN users u ON (
               CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END = u.id
             )
             WHERE (f.requester_id = ? OR f.addressee_id = ?) AND f.status = 'accepted'
             ORDER BY u.nickname ASC`
          )
            .bind(currentUser.uid, currentUser.uid, currentUser.uid)
            .all();

          const incoming = await env.DB.prepare(
            `SELECT u.id AS uid, u.username, u.nickname, u.avatar_color AS avatarColor, u.avatar_url AS avatarUrl, f.created_at AS createdAt
             FROM friendships f
             JOIN users u ON f.requester_id = u.id
             WHERE f.addressee_id = ? AND f.status = 'pending'
             ORDER BY f.created_at DESC`
          )
            .bind(currentUser.uid)
            .all();

          return jsonResponse({
            friends: accepted.results,
            requests: incoming.results,
          });
        }

        if (path === "/api/friends/request" && method === "POST") {
          const body = (await request.json()) as { targetId?: string };
          const targetId = String(body.targetId || "").trim();
          if (!targetId || targetId === currentUser.uid) {
            return errorResponse("无效的目标用户");
          }

          const targetUser = await env.DB.prepare(`SELECT id, nickname FROM users WHERE id = ?`)
            .bind(targetId)
            .first<{ id: string; nickname: string }>();
          if (!targetUser) return errorResponse("用户不存在", 404);

          const existing = await env.DB.prepare(
            `SELECT * FROM friendships
             WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`
          )
            .bind(currentUser.uid, targetId, targetId, currentUser.uid)
            .first<{ id: number; requester_id: string; addressee_id: string; status: string }>();

          const now = Date.now();
          if (existing) {
            if (existing.status === "accepted") {
              return errorResponse("你们已经是好友了");
            }
            if (existing.requester_id === targetId && existing.status === "pending") {
              await env.DB.prepare(
                `UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?`
              )
                .bind(now, existing.id)
                .run();
              ctx.waitUntil(
                Promise.all([
                  pushInboxEvent(env, targetId, { event: "friend_refresh" }),
                  pushInboxEvent(env, currentUser.uid, { event: "friend_refresh" }),
                ])
              );
              return jsonResponse({ status: "accepted", message: "已自动成为好友" });
            }
            return errorResponse("已发送过好友申请，请等待对方确认");
          }

          await env.DB.prepare(
            `INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at)
             VALUES (?, ?, 'pending', ?, ?)`
          )
            .bind(currentUser.uid, targetId, now, now)
            .run();

          ctx.waitUntil(
            pushInboxEvent(env, targetId, {
              event: "friend_request",
              from: currentUser.nickname,
            })
          );

          return jsonResponse({ status: "pending", message: "好友申请已发送" });
        }

        if (path === "/api/friends/respond" && method === "POST") {
          const body = (await request.json()) as {
            requesterId?: string;
            action?: "accept" | "reject";
          };
          const requesterId = String(body.requesterId || "");
          const action = body.action;
          if (!requesterId || (action !== "accept" && action !== "reject")) {
            return errorResponse("参数错误");
          }

          if (action === "accept") {
            await env.DB.prepare(
              `UPDATE friendships SET status = 'accepted', updated_at = ?
               WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`
            )
              .bind(Date.now(), requesterId, currentUser.uid)
              .run();

            ctx.waitUntil(
              Promise.all([
                pushInboxEvent(env, requesterId, {
                  event: "friend_accepted",
                  by: currentUser.nickname,
                }),
                pushInboxEvent(env, currentUser.uid, { event: "friend_refresh" }),
              ])
            );
            return jsonResponse({ ok: true, status: "accepted" });
          } else {
            await env.DB.prepare(
              `DELETE FROM friendships WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`
            )
              .bind(requesterId, currentUser.uid)
              .run();
            return jsonResponse({ ok: true, status: "rejected" });
          }
        }

        const delFriendMatch = path.match(/^\/api\/friends\/([^/]+)$/);
        if (delFriendMatch && method === "DELETE") {
          const friendId = decodeURIComponent(delFriendMatch[1]);
          await env.DB.prepare(
            `DELETE FROM friendships
             WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`
          )
            .bind(currentUser.uid, friendId, friendId, currentUser.uid)
            .run();

          const roomId = makeDmRoomId(currentUser.uid, friendId);
          ctx.waitUntil(
            Promise.all([
              pushInboxEvent(env, friendId, { event: "friend_refresh" }),
              pushInboxEvent(env, currentUser.uid, { event: "friend_refresh" }),
              removeInboxConversation(env, friendId, roomId),
              removeInboxConversation(env, currentUser.uid, roomId),
            ])
          );
          return jsonResponse({ ok: true });
        }

        // ===================================================================
        // 5. 群组管理 (/api/groups*)
        // ===================================================================
        if (path === "/api/groups" && method === "GET") {
          const rows = await env.DB.prepare(
            `SELECT g.id, g.name, g.owner_id AS ownerId, g.notice, g.invite_code AS inviteCode,
                    gm.role, gm.muted_until AS mutedUntil,
                    (SELECT COUNT(*) FROM group_members m2 WHERE m2.group_id = g.id) AS memberCount
             FROM group_members gm
             JOIN groups g ON g.id = gm.group_id
             WHERE gm.user_id = ?
             ORDER BY g.created_at DESC`
          )
            .bind(currentUser.uid)
            .all();
          return jsonResponse({ groups: rows.results });
        }

        if (path === "/api/groups" && method === "POST") {
          const body = (await request.json()) as { name?: string; notice?: string };
          const name = String(body.name || "").trim();
          const notice = String(body.notice || "").trim().slice(0, 300);
          if (name.length < 1 || name.length > 32) {
            return errorResponse("群名称需为 1~32 个字符");
          }

          const groupId = crypto.randomUUID();
          const inviteCode = generateInviteCode(8);
          const now = Date.now();

          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO groups (id, name, owner_id, notice, invite_code, created_at) VALUES (?, ?, ?, ?, ?, ?)`
            ).bind(groupId, name, currentUser.uid, notice, inviteCode, now),
            env.DB.prepare(
              `INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`
            ).bind(groupId, currentUser.uid, now),
          ]);

          const roomStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(makeGroupRoomId(groupId)));
          ctx.waitUntil(
            roomStub.fetch("https://internal/internal/system", {
              method: "POST",
              body: JSON.stringify({
                content: `${currentUser.nickname} 创建了群聊「${name}」，邀请码：${inviteCode}`,
              }),
            })
          );

          return jsonResponse({
            group: { id: groupId, name, inviteCode, notice, role: "owner", memberCount: 1 },
          });
        }

        if (path === "/api/groups/join" && method === "POST") {
          const body = (await request.json()) as { inviteCode?: string };
          const code = String(body.inviteCode || "").trim().toUpperCase();
          if (!code) return errorResponse("请输入群邀请码");

          const group = await env.DB.prepare(`SELECT id, name FROM groups WHERE invite_code = ?`)
            .bind(code)
            .first<{ id: string; name: string }>();
          if (!group) return errorResponse("邀请码无效或群组不存在", 404);

          const existing = await env.DB.prepare(
            `SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?`
          )
            .bind(group.id, currentUser.uid)
            .first();
          if (existing) return errorResponse("你已经在该群聊中");

          await env.DB.prepare(
            `INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)`
          )
            .bind(group.id, currentUser.uid, Date.now())
            .run();

          const roomStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(makeGroupRoomId(group.id)));
          ctx.waitUntil(
            roomStub.fetch("https://internal/internal/system", {
              method: "POST",
              body: JSON.stringify({ content: `${currentUser.nickname} 加入了群聊` }),
            })
          );

          return jsonResponse({ ok: true, group });
        }

        const membersMatch = path.match(/^\/api\/groups\/([^/]+)\/members$/);
        if (membersMatch && method === "GET") {
          const groupId = decodeURIComponent(membersMatch[1]);
          const isMember = await env.DB.prepare(
            `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
          )
            .bind(groupId, currentUser.uid)
            .first();
          if (!isMember) return errorResponse("你不是该群成员", 403);

          const members = await env.DB.prepare(
            `SELECT u.id AS uid, u.username, u.nickname, u.avatar_color AS avatarColor, u.avatar_url AS avatarUrl,
                    gm.role, gm.muted_until AS mutedUntil
             FROM group_members gm
             JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = ?
             ORDER BY CASE gm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, gm.joined_at ASC`
          )
            .bind(groupId)
            .all();

          return jsonResponse({ members: members.results });
        }

        const noticeMatch = path.match(/^\/api\/groups\/([^/]+)\/notice$/);
        if (noticeMatch && method === "POST") {
          const groupId = decodeURIComponent(noticeMatch[1]);
          const me = await env.DB.prepare(
            `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
          )
            .bind(groupId, currentUser.uid)
            .first<{ role: string }>();

          if (!me || (me.role !== "owner" && me.role !== "admin")) {
            return errorResponse("仅群主或管理员可修改公告", 403);
          }

          const body = (await request.json()) as { notice?: string };
          const notice = String(body.notice || "").trim().slice(0, 300);

          await env.DB.prepare(`UPDATE groups SET notice = ? WHERE id = ?`)
            .bind(notice, groupId)
            .run();

          const roomStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(makeGroupRoomId(groupId)));
          ctx.waitUntil(
            roomStub.fetch("https://internal/internal/system", {
              method: "POST",
              body: JSON.stringify({
                content: `${currentUser.nickname} 更新了群公告：${notice || "(已清空)"}`,
              }),
            })
          );

          return jsonResponse({ ok: true, notice });
        }

        const kickMatch = path.match(/^\/api\/groups\/([^/]+)\/kick$/);
        if (kickMatch && method === "POST") {
          const groupId = decodeURIComponent(kickMatch[1]);
          const body = (await request.json()) as { targetUid?: string };
          const targetUid = String(body.targetUid || "");
          if (!targetUid || targetUid === currentUser.uid) return errorResponse("无效操作");

          const me = await env.DB.prepare(
            `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
          )
            .bind(groupId, currentUser.uid)
            .first<{ role: string }>();
          const target = await env.DB.prepare(
            `SELECT gm.role, u.nickname FROM group_members gm JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = ? AND gm.user_id = ?`
          )
            .bind(groupId, targetUid)
            .first<{ role: string; nickname: string }>();

          if (!me || !target) return errorResponse("成员不存在", 404);
          if (me.role !== "owner" && !(me.role === "admin" && target.role === "member")) {
            return errorResponse("权限不足", 403);
          }

          await env.DB.prepare(`DELETE FROM group_members WHERE group_id = ? AND user_id = ?`)
            .bind(groupId, targetUid)
            .run();

          const roomId = makeGroupRoomId(groupId);
          const roomStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
          ctx.waitUntil(
            Promise.all([
              roomStub.fetch("https://internal/internal/system", {
                method: "POST",
                body: JSON.stringify({
                  content: `${target.nickname} 已被移出群聊`,
                  kickUid: targetUid,
                  roomId,
                }),
              }),
              pushInboxEvent(env, targetUid, { event: "group_refresh" }),
              removeInboxConversation(env, targetUid, roomId),
            ])
          );

          return jsonResponse({ ok: true });
        }

        const muteMatch = path.match(/^\/api\/groups\/([^/]+)\/mute$/);
        if (muteMatch && method === "POST") {
          const groupId = decodeURIComponent(muteMatch[1]);
          const body = (await request.json()) as { targetUid?: string; minutes?: number };
          const targetUid = String(body.targetUid || "");
          const minutes = Number(body.minutes || 0);

          const me = await env.DB.prepare(
            `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
          )
            .bind(groupId, currentUser.uid)
            .first<{ role: string }>();
          const target = await env.DB.prepare(
            `SELECT gm.role, u.nickname FROM group_members gm JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = ? AND gm.user_id = ?`
          )
            .bind(groupId, targetUid)
            .first<{ role: string; nickname: string }>();

          if (!me || !target) return errorResponse("成员不存在", 404);
          if (me.role !== "owner" && !(me.role === "admin" && target.role === "member")) {
            return errorResponse("权限不足", 403);
          }

          const mutedUntil = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
          await env.DB.prepare(
            `UPDATE group_members SET muted_until = ? WHERE group_id = ? AND user_id = ?`
          )
            .bind(mutedUntil, groupId, targetUid)
            .run();

          const roomStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(makeGroupRoomId(groupId)));
          ctx.waitUntil(
            roomStub.fetch("https://internal/internal/system", {
              method: "POST",
              body: JSON.stringify({
                content:
                  minutes > 0
                    ? `${target.nickname} 被禁言 ${minutes} 分钟`
                    : `${target.nickname} 已被解除禁言`,
              }),
            })
          );

          return jsonResponse({ ok: true, mutedUntil });
        }

        const leaveMatch = path.match(/^\/api\/groups\/([^/]+)\/leave$/);
        if (leaveMatch && method === "POST") {
          const groupId = decodeURIComponent(leaveMatch[1]);
          const me = await env.DB.prepare(
            `SELECT role FROM group_members WHERE group_id = ? AND user_id = ?`
          )
            .bind(groupId, currentUser.uid)
            .first<{ role: string }>();
          if (!me) return errorResponse("你不在该群内", 404);

          await env.DB.prepare(`DELETE FROM group_members WHERE group_id = ? AND user_id = ?`)
            .bind(groupId, currentUser.uid)
            .run();

          const roomId = makeGroupRoomId(groupId);
          const roomStub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));

          if (me.role === "owner") {
            const nextOwner = await env.DB.prepare(
              `SELECT user_id FROM group_members WHERE group_id = ? ORDER BY joined_at ASC LIMIT 1`
            )
              .bind(groupId)
              .first<{ user_id: string }>();

            if (nextOwner) {
              await env.DB.batch([
                env.DB.prepare(`UPDATE groups SET owner_id = ? WHERE id = ?`).bind(
                  nextOwner.user_id,
                  groupId
                ),
                env.DB.prepare(
                  `UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?`
                ).bind(groupId, nextOwner.user_id),
              ]);
            } else {
              await env.DB.prepare(`DELETE FROM groups WHERE id = ?`).bind(groupId).run();
            }
          }

          ctx.waitUntil(
            Promise.all([
              roomStub.fetch("https://internal/internal/system", {
                method: "POST",
                body: JSON.stringify({
                  content: `${currentUser.nickname} 退出了群聊`,
                  kickUid: currentUser.uid,
                  roomId,
                }),
              }),
              removeInboxConversation(env, currentUser.uid, roomId),
            ])
          );

          return jsonResponse({ ok: true });
        }

        return errorResponse("API Route Not Found", 404);
      }

      // =====================================================================
      // 6. 静态前端页面：从 GitHub 仓库实时拉取
      // =====================================================================
      if (method === "GET") {
        return fetchFromGitHub(request, env, ctx, path);
      }

      return errorResponse("Method Not Allowed", 405);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal Server Error";
      return errorResponse(msg, 500);
    }
  },
};
