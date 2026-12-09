// サーバーの住人「ポン」のページと Durable Object の間でやり取りするメッセージの形と、入力の整え方。
// ブラウザ側からも import するので、Workers 専用の API はここでは使わない。
// 文字の整え方はチャットと同じ normalizeText を使い、長さだけを用途ごとに確かめ直す。

import { isReservedName, normalizeText, type BanInfo } from "./chat-protocol";

export const CREATURE_NAME = "ポン";
export const CREATURE_WS_PATH = "/api/creature/ws";
export const CREATURE_ADMIN_API_PREFIX = "/admin/api/creature";

// 正規化したあとの文字数の上限。周辺機器の名前と、パケットとして送る言葉
export const MAX_PART_TEXT_LENGTH = 20;
export const MAX_PACKET_TEXT_LENGTH = 30;

// 周辺機器がこの数に達するか、生まれてからこの日数がたつと世代交代する
export const MAX_PARTS = 60;
export const GENERATION_DAYS = 14;
// 世代交代のとき、残したい票の多い順にこの数まで次の世代へ引き継ぐ
export const KEEP_PARTS_ON_REBOOT = 3;

// 操作ごとに、同じ IP アドレスから続けて行える最短の間隔
export const ACTION_INTERVAL_MS = {
	part: 10 * 60_000,
	packet: 60_000,
	ping: 30_000,
	vote: 10_000,
} as const;
export type ActionType = keyof typeof ACTION_INTERVAL_MS;

// 周辺機器を挿す場所、色、形。どれも決まった値だけを受け付け、
// 画面では値ごとに用意した座標や色コードに置き換えて描く。利用者の入力を SVG の属性に入れないため
export const SLOTS = ["head", "back", "belly", "left", "right", "feet"] as const;
export type Slot = (typeof SLOTS)[number];
export const SLOT_LABELS: Record<Slot, string> = {
	head: "頭",
	back: "背中",
	belly: "おなか",
	left: "左手",
	right: "右手",
	feet: "足",
};

export const COLORS = [
	"red",
	"orange",
	"yellow",
	"green",
	"cyan",
	"blue",
	"purple",
	"pink",
] as const;
export type Color = (typeof COLORS)[number];
export const COLOR_LABELS: Record<Color, string> = {
	red: "赤",
	orange: "オレンジ",
	yellow: "黄",
	green: "緑",
	cyan: "水色",
	blue: "青",
	purple: "紫",
	pink: "ピンク",
};
// 画面に描くときの色。Tailwind の 500 番台の色と同じ値
export const COLOR_HEX: Record<Color, string> = {
	red: "#ef4444",
	orange: "#f97316",
	yellow: "#eab308",
	green: "#22c55e",
	cyan: "#06b6d4",
	blue: "#3b82f6",
	purple: "#a855f7",
	pink: "#ec4899",
};

// 形は利用者が選ぶのではなく、サーバーが名前と場所から決めて保存する
export const SHAPES = ["antenna", "cable", "wing", "horn", "spike", "fin"] as const;
export type Shape = (typeof SHAPES)[number];
export const SHAPE_LABELS: Record<Shape, string> = {
	antenna: "アンテナ",
	cable: "ケーブル",
	wing: "羽根",
	horn: "角",
	spike: "トゲ",
	fin: "ヒレ",
};

export type Part = {
	id: number;
	slot: Slot;
	text: string;
	color: Color;
	shape: Shape;
	createdAt: string; // ISO 8601
	keepVotes: number; // 「残したい」の票数
};

export type WordCount = { word: string; count: number };

// 画面の活動ログに出す出来事。text はサーバーが作った表示用の文
export type ActivityKind = "part" | "packet" | "ping" | "reboot";
export type ActivityLogEntry = {
	id: number;
	kind: ActivityKind;
	text: string;
	createdAt: string; // ISO 8601
};

// 世代履歴（リリースノート）の1行分。周辺機器の中身までは送らない
export type ArchiveSummary = {
	id: number;
	generation: number;
	version: string;
	bornAt: string;
	endedAt: string;
	partCount: number;
	pingTotal: number;
};

export type CreatureState = {
	generation: number; // 1 から始まる
	version: string; // "v<世代>.0"
	bornAt: string; // ISO 8601
	parts: Part[]; // 古い順
	words: WordCount[]; // よく届いた言葉と最近届いた言葉。最大20語
	pingTotal: number; // この世代で受けた ping の数
	activityLog: ActivityLogEntry[]; // 新しい順。最大50件
	archives: ArchiveSummary[]; // 新しい順
};

// ブラウザからサーバーへ送るイベント。接続は匿名で、名前は送らない
export type ClientEvent =
	| { type: "part"; slot: Slot; text: string; color: Color }
	| { type: "packet"; text: string }
	| { type: "ping" }
	| { type: "vote"; partId: number };

// サーバーからブラウザへ送るイベント
export type ServerEvent =
	| { type: "state"; state: CreatureState }
	| { type: "part"; part: Part; activity: ActivityLogEntry }
	| { type: "packet"; word: WordCount; activity: ActivityLogEntry }
	// by は自分の ping への応答なら "you"、ほかの人の ping なら "someone"。誰が送ったかは伝えない
	| { type: "ping"; pingTotal: number; by: "you" | "someone"; activity: ActivityLogEntry }
	// by は ping と同じ意味。画面は by: "you" を受け取ってから、その周辺機器を投票済みとして覚える
	| { type: "vote"; partId: number; keepVotes: number; by: "you" | "someone" }
	| { type: "presence"; online: number }
	// text が空なら吹き出しを消す
	| { type: "speech"; text: string }
	| { type: "reboot"; state: CreatureState }
	| { type: "error"; error: string };

// 管理画面だけが受け取るデータ。応答の形はチャットの管理 API と同じ AdminResult を使う
export type AdminPart = Part & { ipKey: string };
export type AdminWord = WordCount & { lastAt: string };
export type CreatureAdminState = {
	generation: number;
	version: string;
	bornAt: string;
	pingTotal: number;
	parts: AdminPart[];
	words: AdminWord[];
	bans: BanInfo[];
	archives: ArchiveSummary[];
	online: number;
};

export function versionOf(generation: number): string {
	return `v${generation}.0`;
}

export function isSlot(value: unknown): value is Slot {
	return typeof value === "string" && (SLOTS as readonly string[]).includes(value);
}

export function isColor(value: unknown): value is Color {
	return typeof value === "string" && (COLORS as readonly string[]).includes(value);
}

// 32ビットの FNV-1a ハッシュ。同じ文字列からはいつも同じ数を返す。
// サーバーでは形を決めるのに、画面では周辺機器の位置を少しずらすのに使う
export function hashString(value: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < value.length; i++) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

// 同じ場所に同じ名前で挿すと、いつも同じ形になる
export function shapeFor(slot: Slot, text: string): Shape {
	return SHAPES[hashString(`${slot}:${text}`) % SHAPES.length];
}

// チャットと同じ規則で整えたあと、周辺機器の名前として長すぎるものを断る
export function normalizePartText(value: unknown): string | null {
	const text = normalizeText(value);
	if (!text || text.length > MAX_PART_TEXT_LENGTH) return null;
	return text;
}

export function normalizePacketText(value: unknown): string | null {
	const text = normalizeText(value);
	if (!text || text.length > MAX_PACKET_TEXT_LENGTH) return null;
	return text;
}

// 周辺機器の名前で管理人になりすますのを防ぐ。チャットの名前と同じ isReservedName を使う。
// isReservedName は「admin」「管理人」「システム」などの役割の言葉は名前全体が一致したときだけ断り、
// 部分一致で断るのは「Don Arai」「荒井 盾」など本人の名前だけなので、
// 「システム手」「管理人の帽子」のようなふつうの言葉は通る。
// パケットの言葉はポンが受け取ったものとして引用符付きで表示するだけなので、ここでは確かめない
export function isReservedPartText(text: string): boolean {
	return isReservedName(text);
}
