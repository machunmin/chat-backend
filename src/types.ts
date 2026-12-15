import type { ChatRoom, UserInbox } from "./durable-objects";

export interface Env {
  DB: D1Database;
  CHAT_ROOM: DurableObjectNamespace<ChatRoom>;
  USER_INBOX: DurableObjectNamespace<UserInbox>;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN?: string;
  JWT_SECRET?: string;
  REGISTER_CODE?: string;
  TURNIX_TOKEN?: string;
}

export interface JWTPayload {
  uid: string;
  username: string;
  nickname: string;
  avatarColor: string;
  exp: number;
}

// 10 种推送渠道枚举联合类型
export type PushChannel =
  | "pushplus"
  | "serverchan"
  | "dingtalk"
  | "wecom"
  | "feishu"
  | "discord"
  | "telegram"
  | "bark"
  | "webhook"
  | "email";

export interface PushPlusConfig {
  token: string;
  topic?: string;
  template?: "html" | "txt" | "json" | "markdown";
}

export interface ServerChanConfig {
  sendKey: string;
}

export interface DingTalkConfig {
  webhookUrl: string;
  secret?: string;
}

export interface WeComConfig {
  webhookUrl: string;
}

export interface FeishuConfig {
  webhookUrl: string;
  secret?: string;
}

export interface DiscordConfig {
  webhookUrl: string;
}

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface BarkConfig {
  deviceKey: string;
  serverUrl?: string;
  group?: string;
  sound?: string;
}

export interface WebhookConfig {
  url: string;
  headersJson?: string;
}

export interface EmailConfig {
  apiKey: string;
  toEmail: string;
  fromEmail?: string;
  serviceUrl?: string;
}

export interface UserPushConfigRow {
  user_id: string;
  enabled: number;
  channel: PushChannel;
  config_json: string;
  updated_at: number;
}

// Durable Objects 之间通知的消息体结构
export interface InboxNotifyBody {
  roomId: string;
  roomType: "dm" | "group";
  targetId: string;
  displayName: string;
  avatarColor: string;
  lastMsg: string;
  lastSender: string;
  lastTime: number;
  incrementUnread: boolean;
  isMentioned: boolean;
  senderId: string;
  receiverId: string;
  msgType?: string;
  appUrl?: string; // 站点访问根链接
}
