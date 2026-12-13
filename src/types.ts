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
