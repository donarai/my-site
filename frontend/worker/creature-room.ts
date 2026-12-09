import { DurableObject } from "cloudflare:workers";
import type { AdminResult, BanInfo } from "./chat-protocol";
import {
	ACTION_INTERVAL_MS,
	GENERATION_DAYS,
	KEEP_PARTS_ON_REBOOT,
	MAX_PACKET_TEXT_LENGTH,
	MAX_PART_TEXT_LENGTH,
	MAX_PARTS,
	SLOT_LABELS,
	isColor,
	isReservedPartText,
	isSlot,
	normalizePacketText,
	normalizePartText,
	shapeFor,
	versionOf,
	type ActionType,
	type ActivityKind,
	type ActivityLogEntry,
	type ArchiveSummary,
	type ClientEvent,
	type Color,
	type CreatureAdminState,
	type CreatureState,
	type Part,
	type ServerEvent,
	type Shape,
	type Slot,
	type WordCount,
} from "./creature-protocol";
import { POLICY_VIOLATION, rejectConnection } from "./http";
import { toIpKey } from "./ip";

// ポンは1体だけなので、いつも同じ名前の Durable Object を使う
export const CREATURE_HOME = "home";

// 接続したときに送る活動ログの件数と、保存しておく最大件数
const LOG_HISTORY_SIZE = 50;
const LOG_KEEP_SIZE = 200;
// 画面に送る言葉の数。よく届いた言葉をこの数だけ先に選び、残りを最近届いた言葉で埋める
const WORDS_IN_STATE = 20;
const FREQUENT_WORDS_IN_STATE = 10;
// 保存しておく言葉の最大数。超えたら、最後に届いた日時が古いものから消す
const KEEP_WORDS = 300;
// 画面に送る世代履歴の件数と、保存しておく最大件数
const ARCHIVES_IN_STATE = 20;
const KEEP_ARCHIVES = 100;
// 同じ IP アドレスから同時に開ける接続の数と、1分間に接続し直せる回数
const MAX_CONNECTIONS_PER_IP = 5;
const MAX_CONNECTS_PER_MINUTE = 10;
// 受け付ける1メッセージの最大サイズ（JSON 全体の文字数）
const MAX_RAW_LENGTH = 4096;
// 1分間に違反がこの回数に達したら、自動で一定時間締め出す
const STRIKES_BEFORE_BAN = 10;
const AUTO_BAN_MS = 10 * 60_000;
const MINUTE_MS = 60_000;
const GENERATION_MS = GENERATION_DAYS * 24 * 60 * MINUTE_MS;
// 操作の間隔のうち一番長いもの。これより前の操作の記録は判定に使わないので消してよい
const LONGEST_INTERVAL_MS = Math.max(...Object.values(ACTION_INTERVAL_MS));

// 接続ごとに覚えておく情報。休止しても消えないよう、WebSocket に添付して保存する。
// 接続は匿名なので、IP から作ったキーだけを持つ
type Attachment = { ipKey: string };

// IP ごとの接続の回数と違反の回数。メモリにだけ置き、ストレージの書き込み回数を節約する。
// 休止すると消えるが、休止するのは誰も何もしていない間だけなので判定には影響しない。
// 操作の間隔はこれと違って最長10分あり、休止をはさむと消えてしまうので SQLite に保存する
type Activity = { connects: number[]; strikes: number[] };

type MetaKey = "generation" | "born_at" | "ping_total";
type Meta = { generation: number; bornAt: string; pingTotal: number };

type PartRow = {
	id: number;
	slot: string;
	text: string;
	color: string;
	shape: string;
	ip_key: string;
	created_at: string;
	keep_votes: number;
};
type WordRow = { word: string; count: number; last_at: string };
type LogRow = { id: number; kind: string; text: string; created_at: string };
type ArchiveRow = {
	id: number;
	generation: number;
	version: string;
	born_at: string;
	ended_at: string;
	part_count: number;
	ping_total: number;
};
type BanRow = { ip_key: string; until: number; reason: string };

type PartEvent = Extract<ClientEvent, { type: "part" }>;

/**
 * サーバーの住人「ポン」1体分の Durable Object。
 * 訪問者全員の WebSocket 接続をこのオブジェクトが持ち、周辺機器やパケット、ping を受けて全員に配る。
 * 作りはチャットルーム（chat-room.ts）と同じで、Hibernation API を使って誰も操作していない間は休止する。
 * このオブジェクトはインターネットから直接は呼べず、Worker の入口からだけ呼ばれる。
 */
export class CreatureRoom extends DurableObject<CloudflareEnv> {
	private activity = new Map<string, Activity>();
	private lastSweepAt = 0;

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		// 休止から起きるたびに呼ばれるので、ここには軽い処理だけを書く
		const sql = ctx.storage.sql;
		// 世代の番号、誕生日時、この世代の ping の数を、キーと値の組で持つ
		sql.exec(`
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			)
		`);
		sql.exec(`
			CREATE TABLE IF NOT EXISTS parts (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				slot TEXT NOT NULL,
				text TEXT NOT NULL,
				color TEXT NOT NULL,
				shape TEXT NOT NULL,
				ip_key TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL
			)
		`);
		// 主キーを (part_id, ip_key) にして、同じ人が同じ周辺機器に2回投票できないようにする
		sql.exec(`
			CREATE TABLE IF NOT EXISTS part_votes (
				part_id INTEGER NOT NULL,
				ip_key TEXT NOT NULL,
				PRIMARY KEY (part_id, ip_key)
			)
		`);
		sql.exec(`
			CREATE TABLE IF NOT EXISTS words (
				word TEXT PRIMARY KEY,
				count INTEGER NOT NULL,
				last_at TEXT NOT NULL
			)
		`);
		sql.exec(`
			CREATE TABLE IF NOT EXISTS activity_log (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				kind TEXT NOT NULL,
				text TEXT NOT NULL,
				created_at TEXT NOT NULL
			)
		`);
		// 終わった世代の記録。parts_json にはその世代の周辺機器を全部入れるが、IP のキーは入れない
		sql.exec(`
			CREATE TABLE IF NOT EXISTS archives (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				generation INTEGER NOT NULL,
				version TEXT NOT NULL,
				parts_json TEXT NOT NULL,
				ping_total INTEGER NOT NULL,
				born_at TEXT NOT NULL,
				ended_at TEXT NOT NULL
			)
		`);
		sql.exec(`
			CREATE TABLE IF NOT EXISTS bans (
				ip_key TEXT PRIMARY KEY,
				until INTEGER NOT NULL,
				reason TEXT NOT NULL
			)
		`);
		// IP ごとに、操作の種類ごとの最後の時刻。間隔の判定にだけ使い、
		// 一番長い間隔（10分）を過ぎた行は forgetIdleActivity で消す
		sql.exec(`
			CREATE TABLE IF NOT EXISTS action_times (
				ip_key TEXT NOT NULL,
				action TEXT NOT NULL,
				last_at INTEGER NOT NULL,
				PRIMARY KEY (ip_key, action)
			)
		`);
		// 初めて起動したときだけ、第1世代として誕生させる
		sql.exec(
			`INSERT OR IGNORE INTO meta (key, value)
			 VALUES ('generation', '1'), ('born_at', ?), ('ping_total', '0')`,
			new Date().toISOString(),
		);
		// ブラウザが接続維持のために送る "ping" には、休止したまま "pong" を返す。
		// 画面の ping ボタンは {"type":"ping"} という JSON を送るので、こちらには当たらない
		ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);
	}

	// 新しい接続を受け付ける
	async fetch(request: Request): Promise<Response> {
		if (this.env.CREATURE_DISABLED === "true") {
			return rejectConnection("ポンの部屋は現在停止中です");
		}

		// 名前やクエリパラメータは受け取らない。人を区別するのは IP から作ったキーだけ
		const ipKey = toIpKey(request.headers.get("CF-Connecting-IP"));
		const now = Date.now();

		const ban = this.activeBan(ipKey, now);
		if (ban) return rejectConnection(banMessage(ban.until - now));

		this.forgetIdleActivity(now);
		const activity = this.activityOf(ipKey, now);
		if (activity.connects.length >= MAX_CONNECTS_PER_MINUTE) {
			this.addStrike(ipKey, now);
			return rejectConnection("接続のやり直しが多すぎます");
		}
		activity.connects.push(now);

		// タグに IP を付けておくと、getWebSockets(ipKey) で同じ人の接続だけを取り出せる
		if (this.ctx.getWebSockets(ipKey).length >= MAX_CONNECTIONS_PER_IP) {
			return rejectConnection("同時接続数の上限に達しています");
		}

		// 世代交代の条件は、誰かが来たときと操作したときに確かめる
		this.rebootIfDue(now);

		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server, [ipKey]);
		server.serializeAttachment({ ipKey } satisfies Attachment);

		send(server, { type: "state", state: this.currentState() });
		this.broadcastPresence();

		return new Response(null, { status: 101, webSocket: client });
	}

	// 訪問者からメッセージが届いたときに呼ばれる
	async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
		const { ipKey } = ws.deserializeAttachment() as Attachment;
		const now = Date.now();

		if (this.env.CREATURE_DISABLED === "true") {
			ws.close(POLICY_VIOLATION, "ポンの部屋は現在停止中です");
			return;
		}

		// 正規の画面からは送られてこないデータ。すぐに切断する
		if (typeof raw !== "string" || raw.length > MAX_RAW_LENGTH) {
			this.disconnectForAbuse(ws, ipKey, now);
			return;
		}
		const event = parseClientEvent(raw);
		if (!event) {
			this.disconnectForAbuse(ws, ipKey, now);
			return;
		}

		this.forgetIdleActivity(now);
		this.rebootIfDue(now);

		// 間隔の判定は接続ごとではなく IP ごと。接続し直しても、休止をはさんでもリセットされない
		const waitMs = this.remainingWait(ipKey, event.type, now);
		if (waitMs > 0) {
			this.refuse(ws, ipKey, now, intervalMessage(event.type, waitMs));
			return;
		}

		switch (event.type) {
			case "part":
				this.attachPart(ipKey, event, now, ws);
				break;
			case "packet":
				this.receivePacket(ipKey, event.text, now, ws);
				break;
			case "ping":
				this.receivePing(ipKey, now, ws);
				break;
			case "vote":
				this.receiveVote(ipKey, event.partId, now, ws);
				break;
		}
	}

	// 訪問者が抜けたときに呼ばれる。
	// 互換性日付が 2026-04-07 以降なので、切断への応答はランタイムが自動で返す
	async webSocketClose(ws: WebSocket) {
		this.broadcastPresence(ws);
	}

	async webSocketError(ws: WebSocket) {
		this.broadcastPresence(ws);
	}

	// ---- ここから下は管理画面用。Worker の入口で管理者だと確認してから呼ばれる ----

	adminState(): CreatureAdminState {
		const now = Date.now();
		this.ctx.storage.sql.exec("DELETE FROM bans WHERE until <= ?", now);
		const meta = this.readMeta();
		const parts = this.partRows().map((row) => ({ ...toPart(row), ipKey: row.ip_key }));
		const words = this.ctx.storage.sql
			.exec<WordRow>("SELECT word, count, last_at FROM words ORDER BY last_at DESC")
			.toArray()
			.map((row) => ({ word: row.word, count: row.count, lastAt: row.last_at }));
		const bans: BanInfo[] = this.ctx.storage.sql
			.exec<BanRow>("SELECT ip_key, until, reason FROM bans ORDER BY until DESC")
			.toArray()
			.map((row) => ({ ipKey: row.ip_key, until: row.until, reason: row.reason }));
		return {
			generation: meta.generation,
			version: versionOf(meta.generation),
			bornAt: meta.bornAt,
			pingTotal: meta.pingTotal,
			parts,
			words,
			bans,
			archives: this.archiveSummaries(KEEP_ARCHIVES),
			online: this.openSockets().length,
		};
	}

	adminDeletePart(id: number): AdminResult {
		const [row] = this.ctx.storage.sql
			.exec<{ slot: string; text: string }>(
				"DELETE FROM parts WHERE id = ? RETURNING slot, text",
				id,
			)
			.toArray();
		if (!row) return { ok: false, error: "周辺機器が見つかりません" };
		this.ctx.storage.sql.exec("DELETE FROM part_votes WHERE part_id = ?", id);
		// 活動ログに残った同じ文も消し、消した周辺機器の名前が画面に残らないようにする
		this.ctx.storage.sql.exec(
			"DELETE FROM activity_log WHERE kind = 'part' AND text = ?",
			partLogText(row.slot as Slot, row.text),
		);
		this.broadcastAfterDelete();
		return { ok: true };
	}

	adminDeleteWord(word: string): AdminResult {
		const deleted = this.ctx.storage.sql
			.exec("DELETE FROM words WHERE word = ? RETURNING word", word)
			.toArray();
		if (deleted.length === 0) return { ok: false, error: "言葉が見つかりません" };
		this.ctx.storage.sql.exec(
			"DELETE FROM activity_log WHERE kind = 'packet' AND text = ?",
			packetLogText(word),
		);
		this.broadcastAfterDelete();
		return { ok: true };
	}

	// 消したものが画面に残らないよう、全員に状態を送り直し、吹き出しも消す。
	// 吹き出しの文はサーバーに保存していないので、消したものを含むかどうかは確かめずに消す
	private broadcastAfterDelete() {
		this.broadcast({ type: "state", state: this.currentState() });
		this.broadcast({ type: "speech", text: "" });
	}

	// チャットの adminBan と同じく、指定した周辺機器を挿した人の IP キーで締め出す
	adminBan(partId: number, minutes: number): AdminResult {
		const [row] = this.ctx.storage.sql
			.exec<{ ip_key: string }>("SELECT ip_key FROM parts WHERE id = ?", partId)
			.toArray();
		if (!row) return { ok: false, error: "周辺機器が見つかりません" };
		if (!row.ip_key) return { ok: false, error: "この周辺機器を挿した人は締め出せません" };
		this.ban(row.ip_key, Date.now() + minutes * MINUTE_MS, "管理者による締め出し");
		return { ok: true };
	}

	adminUnban(ipKey: string): AdminResult {
		this.ctx.storage.sql.exec("DELETE FROM bans WHERE ip_key = ?", ipKey);
		this.activity.delete(ipKey);
		return { ok: true };
	}

	// 手動の世代交代。自動のときと違い、周辺機器が1つもなくても履歴に残す
	adminReboot(): AdminResult {
		this.reboot(this.readMeta(), Date.now());
		return { ok: true };
	}

	// ---- 訪問者の操作 ----

	private attachPart(ipKey: string, event: PartEvent, now: number, ws: WebSocket) {
		const text = normalizePartText(event.text);
		if (!text) {
			this.refuse(ws, ipKey, now, `周辺機器の名前は1〜${MAX_PART_TEXT_LENGTH}文字で入力してください`);
			return;
		}
		if (isReservedPartText(text)) {
			this.refuse(ws, ipKey, now, "その名前の周辺機器は挿せません");
			return;
		}
		this.recordAction(ipKey, "part", now);

		const createdAt = new Date(now).toISOString();
		const shape = shapeFor(event.slot, text);
		const { id } = this.ctx.storage.sql
			.exec<{ id: number }>(
				`INSERT INTO parts (slot, text, color, shape, ip_key, created_at)
				 VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
				event.slot,
				text,
				event.color,
				shape,
				ipKey,
				createdAt,
			)
			.one();
		const activity = this.addLog("part", partLogText(event.slot, text), now);
		this.broadcast({
			type: "part",
			part: { id, slot: event.slot, text, color: event.color, shape, createdAt, keepVotes: 0 },
			activity,
		});

		// 上限の数に達したら、その場で世代交代する
		this.rebootIfDue(now);
	}

	private receivePacket(ipKey: string, value: string, now: number, ws: WebSocket) {
		const word = normalizePacketText(value);
		if (!word) {
			this.refuse(ws, ipKey, now, `パケットは1〜${MAX_PACKET_TEXT_LENGTH}文字で入力してください`);
			return;
		}
		this.recordAction(ipKey, "packet", now);

		// 送られた文全体を1つの言葉として数える
		const { count } = this.ctx.storage.sql
			.exec<{ count: number }>(
				`INSERT INTO words (word, count, last_at) VALUES (?, 1, ?)
				 ON CONFLICT (word) DO UPDATE SET count = count + 1, last_at = excluded.last_at
				 RETURNING count`,
				word,
				new Date(now).toISOString(),
			)
			.one();
		// 新しい言葉が増えたときだけ、古い言葉を消して保存量が増え続けないようにする
		if (count === 1) {
			this.ctx.storage.sql.exec(
				"DELETE FROM words WHERE word IN (SELECT word FROM words ORDER BY last_at DESC LIMIT -1 OFFSET ?)",
				KEEP_WORDS,
			);
		}

		const activity = this.addLog("packet", packetLogText(word), now);
		this.broadcast({ type: "packet", word: { word, count }, activity });

		// 覚えているほかの言葉から2つまで選び、発言に混ぜる
		const others = this.ctx.storage.sql
			.exec<{ word: string }>(
				"SELECT word FROM words WHERE word <> ? ORDER BY RANDOM() LIMIT 2",
				word,
			)
			.toArray()
			.map((row) => row.word);
		this.broadcast({ type: "speech", text: makeSpeech({ word, count, others }) });
	}

	private receivePing(ipKey: string, now: number, ws: WebSocket) {
		this.recordAction(ipKey, "ping", now);
		const { value } = this.ctx.storage.sql
			.exec<{ value: string }>(
				"UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'ping_total' RETURNING value",
			)
			.one();
		const pingTotal = Number(value);
		const activity = this.addLog("ping", `ping を受信した（${pingTotal}回目）`, now);
		// 送った本人にだけ by: "you" を付け、画面で pong! と応答を表示できるようにする
		for (const socket of this.openSockets()) {
			send(socket, {
				type: "ping",
				pingTotal,
				by: socket === ws ? "you" : "someone",
				activity,
			});
		}
	}

	private receiveVote(ipKey: string, partId: number, now: number, ws: WebSocket) {
		const [part] = this.ctx.storage.sql
			.exec<{ id: number }>("SELECT id FROM parts WHERE id = ?", partId)
			.toArray();
		if (!part) {
			// 投票と同時に世代交代や削除が起きると、正規の画面からでも届くので違反には数えない。
			// ただし間隔は使ったことにして、存在しない番号を連続で送られても負荷が増えないようにする
			this.recordAction(ipKey, "vote", now);
			send(ws, { type: "error", error: "その周辺機器はもう外れています" });
			return;
		}
		const inserted = this.ctx.storage.sql
			.exec(
				"INSERT OR IGNORE INTO part_votes (part_id, ip_key) VALUES (?, ?) RETURNING part_id",
				partId,
				ipKey,
			)
			.toArray();
		if (inserted.length === 0) {
			this.refuse(ws, ipKey, now, "この周辺機器にはもう投票しています");
			return;
		}
		this.recordAction(ipKey, "vote", now);

		const { keep_votes } = this.ctx.storage.sql
			.exec<{ keep_votes: number }>(
				"SELECT COUNT(*) AS keep_votes FROM part_votes WHERE part_id = ?",
				partId,
			)
			.one();
		// 投票した本人にだけ by: "you" を付け、画面が投票済みとして覚えられるようにする
		for (const socket of this.openSockets()) {
			send(socket, {
				type: "vote",
				partId,
				keepVotes: keep_votes,
				by: socket === ws ? "you" : "someone",
			});
		}
	}

	// ---- 世代交代 ----

	// 周辺機器が上限に達したか、誕生から一定の日数がたっていれば世代交代する
	private rebootIfDue(now: number) {
		const meta = this.readMeta();
		const { count } = this.ctx.storage.sql
			.exec<{ count: number }>("SELECT COUNT(*) AS count FROM parts")
			.one();
		if (count >= MAX_PARTS) {
			this.reboot(meta, now);
			return;
		}
		if (now - Date.parse(meta.bornAt) < GENERATION_MS) return;
		if (count === 0) {
			// 周辺機器が1つもない世代は履歴に残さず、誕生日時だけを新しくする
			this.writeMeta("born_at", new Date(now).toISOString());
			this.broadcast({ type: "state", state: this.currentState() });
			return;
		}
		this.reboot(meta, now);
	}

	private reboot(meta: Meta, now: number) {
		const sql = this.ctx.storage.sql;
		const rows = this.partRows();
		const nextVersion = versionOf(meta.generation + 1);
		// 残したい票の多い順に選ぶ。同じ票数なら先に挿さったものを優先する。
		// 票が1つもない周辺機器は誰も残したがっていないので引き継がない。
		// 0票も候補にすると、投票がない限り最初の3つが世代をまたいでずっと残り続けるため
		const kept = rows
			.filter((row) => row.keep_votes > 0)
			.sort((a, b) => b.keep_votes - a.keep_votes || a.id - b.id)
			.slice(0, KEEP_PARTS_ON_REBOOT)
			.sort((a, b) => a.id - b.id);

		// 途中で失敗して世代の番号と中身が食い違わないよう、まとめて1つのトランザクションで書く
		this.ctx.storage.transactionSync(() => {
			sql.exec(
				`INSERT INTO archives (generation, version, parts_json, ping_total, born_at, ended_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
				meta.generation,
				versionOf(meta.generation),
				JSON.stringify(rows.map(toPart)),
				meta.pingTotal,
				meta.bornAt,
				new Date(now).toISOString(),
			);
			sql.exec(
				"DELETE FROM archives WHERE id NOT IN (SELECT id FROM archives ORDER BY id DESC LIMIT ?)",
				KEEP_ARCHIVES,
			);

			// 引き継ぐ周辺機器は番号を振り直し、票は0からにする。
			// 挿した人の IP キーは、管理画面から締め出せるように残す
			sql.exec("DELETE FROM part_votes");
			sql.exec("DELETE FROM parts");
			for (const row of kept) {
				sql.exec(
					`INSERT INTO parts (slot, text, color, shape, ip_key, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)`,
					row.slot,
					row.text,
					row.color,
					row.shape,
					row.ip_key,
					row.created_at,
				);
			}
			// 言葉は引き継がない。ping の数は世代ごとに数え直す
			sql.exec("DELETE FROM words");
			this.writeMeta("generation", meta.generation + 1);
			this.writeMeta("born_at", new Date(now).toISOString());
			this.writeMeta("ping_total", 0);
			this.addLog(
				"reboot",
				`再起動して ${nextVersion} になった（引き継いだ周辺機器 ${kept.length}個）`,
				now,
			);
		});

		this.broadcast({ type: "reboot", state: this.currentState() });
		const keptNames = kept.map((row) => `『${row.text}』`).join("");
		this.broadcast({
			type: "speech",
			text: keptNames
				? `INFO pong: ${nextVersion} で再起動した。${keptNames}は持ってこられた`
				: `INFO pong: ${nextVersion} で再起動した。前のことはなにも覚えていない`,
		});
	}

	// ---- 内部の処理 ----

	private currentState(): CreatureState {
		const meta = this.readMeta();
		return {
			generation: meta.generation,
			version: versionOf(meta.generation),
			bornAt: meta.bornAt,
			parts: this.partRows().map(toPart),
			words: this.featuredWords(),
			pingTotal: meta.pingTotal,
			activityLog: this.recentLog(),
			archives: this.archiveSummaries(ARCHIVES_IN_STATE),
		};
	}

	private readMeta(): Meta {
		const values = new Map(
			this.ctx.storage.sql
				.exec<{ key: string; value: string }>("SELECT key, value FROM meta")
				.toArray()
				.map((row) => [row.key, row.value]),
		);
		return {
			generation: Number(values.get("generation") ?? 1),
			bornAt: values.get("born_at") ?? new Date().toISOString(),
			pingTotal: Number(values.get("ping_total") ?? 0),
		};
	}

	private writeMeta(key: MetaKey, value: string | number) {
		this.ctx.storage.sql.exec(
			`INSERT INTO meta (key, value) VALUES (?, ?)
			 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			key,
			String(value),
		);
	}

	// 周辺機器を古い順に、残したい票の数と一緒に取り出す
	private partRows(): PartRow[] {
		return this.ctx.storage.sql
			.exec<PartRow>(
				`SELECT p.id, p.slot, p.text, p.color, p.shape, p.ip_key, p.created_at,
				        COUNT(v.part_id) AS keep_votes
				 FROM parts p LEFT JOIN part_votes v ON v.part_id = p.id
				 GROUP BY p.id ORDER BY p.id`,
			)
			.toArray();
	}

	// 画面に出す言葉。よく届いた言葉を先に選び、残りを最近届いた言葉で埋める
	private featuredWords(): WordCount[] {
		const frequent = this.ctx.storage.sql
			.exec<WordRow>(
				"SELECT word, count, last_at FROM words ORDER BY count DESC, last_at DESC LIMIT ?",
				FREQUENT_WORDS_IN_STATE,
			)
			.toArray();
		const recent = this.ctx.storage.sql
			.exec<WordRow>(
				"SELECT word, count, last_at FROM words ORDER BY last_at DESC LIMIT ?",
				WORDS_IN_STATE,
			)
			.toArray();
		const picked = new Map<string, WordCount>();
		for (const row of [...frequent, ...recent]) {
			if (picked.size >= WORDS_IN_STATE) break;
			if (!picked.has(row.word)) picked.set(row.word, { word: row.word, count: row.count });
		}
		return [...picked.values()];
	}

	private recentLog(): ActivityLogEntry[] {
		return this.ctx.storage.sql
			.exec<LogRow>(
				"SELECT id, kind, text, created_at FROM activity_log ORDER BY id DESC LIMIT ?",
				LOG_HISTORY_SIZE,
			)
			.toArray()
			.map(toLogEntry);
	}

	// 周辺機器の数は parts_json の配列の長さから数え、中身は送らない
	private archiveSummaries(limit: number): ArchiveSummary[] {
		return this.ctx.storage.sql
			.exec<ArchiveRow>(
				`SELECT id, generation, version, born_at, ended_at,
				        json_array_length(parts_json) AS part_count, ping_total
				 FROM archives ORDER BY id DESC LIMIT ?`,
				limit,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				generation: row.generation,
				version: row.version,
				bornAt: row.born_at,
				endedAt: row.ended_at,
				partCount: row.part_count,
				pingTotal: row.ping_total,
			}));
	}

	private addLog(kind: ActivityKind, text: string, now: number): ActivityLogEntry {
		const createdAt = new Date(now).toISOString();
		const { id } = this.ctx.storage.sql
			.exec<{ id: number }>(
				"INSERT INTO activity_log (kind, text, created_at) VALUES (?, ?, ?) RETURNING id",
				kind,
				text,
				createdAt,
			)
			.one();
		// 古いログを消して、保存量が増え続けないようにする
		this.ctx.storage.sql.exec("DELETE FROM activity_log WHERE id <= ?", id - LOG_KEEP_SIZE);
		return { id, kind, text, createdAt };
	}

	// 前回の同じ操作から、あと何ミリ秒待つ必要があるか
	private remainingWait(ipKey: string, action: ActionType, now: number): number {
		const [row] = this.ctx.storage.sql
			.exec<{ last_at: number }>(
				"SELECT last_at FROM action_times WHERE ip_key = ? AND action = ?",
				ipKey,
				action,
			)
			.toArray();
		if (!row) return 0;
		return Math.max(0, row.last_at + ACTION_INTERVAL_MS[action] - now);
	}

	private recordAction(ipKey: string, action: ActionType, now: number) {
		this.ctx.storage.sql.exec(
			`INSERT INTO action_times (ip_key, action, last_at) VALUES (?, ?, ?)
			 ON CONFLICT (ip_key, action) DO UPDATE SET last_at = excluded.last_at`,
			ipKey,
			action,
			now,
		);
	}

	// 届いた操作を断る。チャットと同じく、断った回数を違反として数える
	private refuse(ws: WebSocket, ipKey: string, now: number, error: string) {
		send(ws, { type: "error", error });
		this.addStrike(ipKey, now);
	}

	// IP ごとの行動記録を取り出す。1分より古い記録はここで捨てる
	private activityOf(ipKey: string, now: number): Activity {
		let activity = this.activity.get(ipKey);
		if (!activity) {
			activity = { connects: [], strikes: [] };
			this.activity.set(ipKey, activity);
		}
		activity.connects = activity.connects.filter((t) => now - t < MINUTE_MS);
		activity.strikes = activity.strikes.filter((t) => now - t < MINUTE_MS);
		return activity;
	}

	// 1分以上動きのない IP の記録を捨てる。捨てずにおくと、休止するまでの間
	// 訪れた IP の数だけメモリが増え続け、IP を変えながら接続されると上限に達しうる。
	// 保存している操作の時刻のうち一番長い間隔を過ぎたものと、期限の切れた締め出しも、ここでまとめて消す
	private forgetIdleActivity(now: number) {
		if (now - this.lastSweepAt < MINUTE_MS) return;
		this.lastSweepAt = now;
		for (const [ipKey, activity] of this.activity) {
			const lastSeenAt = Math.max(
				activity.connects.at(-1) ?? 0,
				activity.strikes.at(-1) ?? 0,
			);
			if (now - lastSeenAt >= MINUTE_MS) this.activity.delete(ipKey);
		}
		this.ctx.storage.sql.exec(
			"DELETE FROM action_times WHERE last_at <= ?",
			now - LONGEST_INTERVAL_MS,
		);
		this.ctx.storage.sql.exec("DELETE FROM bans WHERE until <= ?", now);
	}

	// 違反を1回数える。1分間に一定回数を超えたら自動で締め出す
	private addStrike(ipKey: string, now: number) {
		const activity = this.activityOf(ipKey, now);
		activity.strikes.push(now);
		if (activity.strikes.length >= STRIKES_BEFORE_BAN) {
			activity.strikes = [];
			this.ban(ipKey, now + AUTO_BAN_MS, "違反の繰り返しによる自動の締め出し");
		}
	}

	private disconnectForAbuse(ws: WebSocket, ipKey: string, now: number) {
		this.addStrike(ipKey, now);
		ws.close(POLICY_VIOLATION, "不正なデータを受信したため切断しました");
	}

	// 締め出しは保存しておき、休止や再起動のあとも有効にする
	private ban(ipKey: string, until: number, reason: string) {
		this.ctx.storage.sql.exec(
			`INSERT INTO bans (ip_key, until, reason) VALUES (?, ?, ?)
			 ON CONFLICT (ip_key) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
			ipKey,
			until,
			reason,
		);
		for (const ws of this.ctx.getWebSockets(ipKey)) {
			ws.close(POLICY_VIOLATION, "参加が制限されました");
		}
		this.broadcastPresence();
	}

	private activeBan(ipKey: string, now: number): BanRow | null {
		const [row] = this.ctx.storage.sql
			.exec<BanRow>("SELECT ip_key, until, reason FROM bans WHERE ip_key = ?", ipKey)
			.toArray();
		if (!row) return null;
		if (row.until <= now) {
			this.ctx.storage.sql.exec("DELETE FROM bans WHERE ip_key = ?", ipKey);
			return null;
		}
		return row;
	}

	// 開いている接続の一覧。切断処理中の接続は除く
	private openSockets(closing?: WebSocket): WebSocket[] {
		return this.ctx
			.getWebSockets()
			.filter((ws) => ws !== closing && ws.readyState === WebSocket.OPEN);
	}

	private broadcast(event: ServerEvent) {
		for (const ws of this.openSockets()) send(ws, event);
	}

	// 今いる人数を全員に知らせる
	private broadcastPresence(closing?: WebSocket) {
		const sockets = this.openSockets(closing);
		for (const ws of sockets) send(ws, { type: "presence", online: sockets.length });
	}
}

// 保存する値は受け付けるときに確かめているので、ここでは型だけを付け直す
function toPart(row: PartRow): Part {
	return {
		id: row.id,
		slot: row.slot as Slot,
		text: row.text,
		color: row.color as Color,
		shape: row.shape as Shape,
		createdAt: row.created_at,
		keepVotes: row.keep_votes,
	};
}

function toLogEntry(row: LogRow): ActivityLogEntry {
	return {
		id: row.id,
		kind: row.kind as ActivityKind,
		text: row.text,
		createdAt: row.created_at,
	};
}

// 活動ログの文。管理画面から周辺機器や言葉を消すときも、同じ文を作って対応するログを探す
function partLogText(slot: Slot, text: string): string {
	return `${SLOT_LABELS[slot]}に『${text}』が挿さった`;
}

function packetLogText(word: string): string {
	return `パケット『${word}』を受信した`;
}

type SpeechInput = { word: string; count: number; others: string[] };

// ポンの発言の文案。外部の API や AI は使わず、この中から毎回ランダムに1つ選ぶ。
// 条件に合わない文案は null を返し、候補から外す
const SPEECHES: ((input: SpeechInput) => string | null)[] = [
	({ word }) => `INFO pong: 「${word}」を受信した`,
	({ word }) => `「${word}」… おいしい`,
	({ word }) => `「${word}」ってなに？ もっと送って`,
	({ word }) => `WARN pong: 「${word}」で回路が少しあたたかくなった`,
	({ word, count }) => (count >= 2 ? `「${word}」は${count}回目。だいぶ覚えた` : null),
	({ word, others }) =>
		others.length >= 1 ? `「${others[0]}」と「${word}」… つながった気がする` : null,
	({ word, others }) =>
		others.length >= 2
			? `「${others[0]}」「${others[1]}」「${word}」… そういう夢を見た`
			: null,
];

function makeSpeech(input: SpeechInput): string {
	const candidates = SPEECHES.map((speech) => speech(input)).filter(
		(text): text is string => text !== null,
	);
	return candidates[Math.floor(Math.random() * candidates.length)];
}

// 届いたデータが決まった形かを、すべての項目について確かめる。
// 余分な項目が付いたものも正規の画面からは送られてこないので、不正な形として扱う
function parseClientEvent(raw: string): ClientEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const event = value as Record<string, unknown>;
	switch (event.type) {
		case "part": {
			const { slot, text, color } = event;
			if (!hasOnlyKeys(event, ["type", "slot", "text", "color"])) return null;
			if (!isSlot(slot) || !isColor(color) || typeof text !== "string") return null;
			return { type: "part", slot, text, color };
		}
		case "packet": {
			const { text } = event;
			if (!hasOnlyKeys(event, ["type", "text"]) || typeof text !== "string") return null;
			return { type: "packet", text };
		}
		case "ping":
			if (!hasOnlyKeys(event, ["type"])) return null;
			return { type: "ping" };
		case "vote": {
			const { partId } = event;
			if (!hasOnlyKeys(event, ["type", "partId"])) return null;
			if (typeof partId !== "number" || !Number.isSafeInteger(partId) || partId <= 0) {
				return null;
			}
			return { type: "vote", partId };
		}
		default:
			return null;
	}
}

function hasOnlyKeys(event: Record<string, unknown>, keys: string[]): boolean {
	const actual = Object.keys(event);
	return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function send(ws: WebSocket, event: ServerEvent) {
	try {
		ws.send(JSON.stringify(event));
	} catch {
		// 相手がすでに切断していたら何もしない
	}
}

// 操作の間隔が足りないときに、ブラウザに伝える文
const ACTION_LABELS: Record<ActionType, string> = {
	part: "次の周辺機器を挿せる",
	packet: "次のパケットを送れる",
	ping: "次の ping を送れる",
	vote: "次に投票できる",
};

function intervalMessage(action: ActionType, waitMs: number): string {
	const seconds = Math.ceil(waitMs / 1000);
	const wait = seconds < 60 ? `${seconds}秒` : `${Math.ceil(seconds / 60)}分`;
	return `${ACTION_LABELS[action]}まで、あと約${wait}です`;
}

// 締め出しの残り時間を、ブラウザに伝える文に直す
function banMessage(remainingMs: number): string {
	const minutes = Math.ceil(remainingMs / MINUTE_MS);
	const wait =
		minutes < 60
			? `${minutes}分`
			: minutes < 48 * 60
				? `${Math.ceil(minutes / 60)}時間`
				: `${Math.ceil(minutes / (24 * 60))}日`;
	return `参加が制限されています。あと約${wait}お待ちください`;
}
