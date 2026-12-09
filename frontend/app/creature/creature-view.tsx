"use client";

import { useEffect, useRef, useState } from "react";
import { formatDateTime } from "@/lib/date";
import {
	ACTION_INTERVAL_MS,
	COLORS,
	COLOR_HEX,
	COLOR_LABELS,
	CREATURE_NAME,
	CREATURE_WS_PATH,
	KEEP_PARTS_ON_REBOOT,
	MAX_PACKET_TEXT_LENGTH,
	MAX_PARTS,
	MAX_PART_TEXT_LENGTH,
	SHAPE_LABELS,
	SLOTS,
	SLOT_LABELS,
	hashString,
	isReservedPartText,
	isSlot,
	normalizePacketText,
	normalizePartText,
	type ActionType,
	type ActivityLogEntry,
	type ClientEvent,
	type Color,
	type CreatureState,
	type Part,
	type ServerEvent,
	type Shape,
	type Slot,
} from "@/worker/creature-protocol";

// 接続が切られないよう、定期的に "ping" を送る間隔。画面の ping ボタンとは別のもの
const KEEPALIVE_INTERVAL_MS = 30_000;
// 再接続を待つ時間の上限
const MAX_RETRY_DELAY_MS = 30_000;
// サーバーが規則違反として切断するときの終了コード
const POLICY_VIOLATION = 1008;
// 「〇分前」や稼働時間の表示を更新する間隔
const CLOCK_INTERVAL_MS = 30_000;
// 活動ログに表示する件数と、手元に残しておく件数（サーバーが接続時に送る件数と同じ）
const VISIBLE_LOG_SIZE = 20;
const KEEP_LOG_SIZE = 50;
// load として数える直近の時間の幅
const LOAD_WINDOW_MS = 10 * 60_000;
// 覚えた言葉として表示する最大数（サーバーが送る数と同じ）
const MAX_VISIBLE_WORDS = 20;
// 周辺機器がこの数以上になると、ポンが重そうにする
const HEAVY_PARTS = 50;
// 在室数がこの人数以上になると、ポンが元気になる
const LIVELY_ONLINE = 5;
// ステージに名前を出す周辺機器の数（新しいものから）と、名前を出す最大の文字数
const LABELED_PARTS = 15;
const MAX_LABEL_CHARS = 8;
// 投票した周辺機器の番号をブラウザに覚えておき、同じものに2回投票しないようにする
const VOTES_STORAGE_KEY = "creature-votes";
const MAX_SAVED_VOTES = 200;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

type Status = "connecting" | "open" | "reconnecting" | "rejected";
type Cooldowns = Record<ActionType, number>;
type Mood = "lively" | "normal" | "sleepy";

function readVotes(): number[] {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(VOTES_STORAGE_KEY) ?? "[]");
		return Array.isArray(saved) ? saved.filter((id) => Number.isSafeInteger(id)) : [];
	} catch {
		return [];
	}
}

function saveVotes(ids: number[]) {
	try {
		localStorage.setItem(VOTES_STORAGE_KEY, JSON.stringify(ids));
	} catch {
		// プライベートモードなどで保存できなくても、投票はできる
	}
}

// サーバーが投票を受け付けたあとにだけ呼び、投票した番号をブラウザに覚えておく
function rememberVote(partId: number) {
	const saved = readVotes();
	if (!saved.includes(partId)) saveVotes([...saved, partId].slice(-MAX_SAVED_VOTES));
}

// 今から操作の間隔だけたった時刻。時刻を読むのでコンポーネントの外に置き、
// 送信ボタンを押したときの処理からだけ呼ぶ
function cooldownEnd(action: ActionType): number {
	return Date.now() + ACTION_INTERVAL_MS[action];
}

function addLogEntry(log: ActivityLogEntry[], entry: ActivityLogEntry): ActivityLogEntry[] {
	return [entry, ...log.filter((e) => e.id !== entry.id)].slice(0, KEEP_LOG_SIZE);
}

export default function CreatureView() {
	const [status, setStatus] = useState<Status>("connecting");
	const [rejectReason, setRejectReason] = useState("");
	const [creature, setCreature] = useState<CreatureState | null>(null);
	const [online, setOnline] = useState(0);
	const [speech, setSpeech] = useState("");
	const [pong, setPong] = useState<{ id: number; total: number } | null>(null);
	const [now, setNow] = useState(0);
	const [error, setError] = useState("");
	const [voted, setVoted] = useState<number[]>([]);
	// 送ったがサーバーの応答をまだ受け取っていない投票。断られたら取り消す
	const [pendingVote, setPendingVote] = useState<number | null>(null);
	// 操作ごとに、次に送れるようになる時刻。0 なら今すぐ送れる
	const [cooldowns, setCooldowns] = useState<Cooldowns>({
		part: 0,
		packet: 0,
		ping: 0,
		vote: 0,
	});
	const [slot, setSlot] = useState<Slot>("head");
	const [color, setColor] = useState<Color>("cyan");
	const [partText, setPartText] = useState("");
	const [packetText, setPacketText] = useState("");
	const socketRef = useRef<WebSocket | null>(null);

	// WebSocket で接続し、切れたら間隔を広げながら再接続する
	useEffect(() => {
		let socket: WebSocket | null = null;
		let retryCount = 0;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
		let disposed = false;

		const handleEvent = (event: ServerEvent) => {
			switch (event.type) {
				case "state":
					setCreature(event.state);
					setVoted(readVotes());
					break;
				case "reboot":
					setCreature(event.state);
					break;
				case "part":
					setCreature((prev) =>
						prev && {
							...prev,
							parts: [...prev.parts.filter((p) => p.id !== event.part.id), event.part],
							activityLog: addLogEntry(prev.activityLog, event.activity),
						},
					);
					break;
				case "packet":
					// 届いた言葉を先頭に出す。並び順は次に state が届いたときにサーバーと同じになる
					setCreature((prev) =>
						prev && {
							...prev,
							words: [
								event.word,
								...prev.words.filter((w) => w.word !== event.word.word),
							].slice(0, MAX_VISIBLE_WORDS),
							activityLog: addLogEntry(prev.activityLog, event.activity),
						},
					);
					break;
				case "ping":
					setCreature((prev) =>
						prev && {
							...prev,
							pingTotal: event.pingTotal,
							activityLog: addLogEntry(prev.activityLog, event.activity),
						},
					);
					if (event.by === "you") setPong({ id: event.activity.id, total: event.pingTotal });
					break;
				case "vote":
					setCreature((prev) =>
						prev && {
							...prev,
							parts: prev.parts.map((p) =>
								p.id === event.partId ? { ...p, keepVotes: event.keepVotes } : p,
							),
						},
					);
					// 自分の投票をサーバーが受け付けたときだけ、投票済みとして覚える
					if (event.by === "you") {
						rememberVote(event.partId);
						setVoted((prev) =>
							prev.includes(event.partId)
								? prev
								: [...prev, event.partId].slice(-MAX_SAVED_VOTES),
						);
						setPendingVote((prev) => (prev === event.partId ? null : prev));
					}
					break;
				case "presence":
					setOnline(event.online);
					break;
				case "speech":
					setSpeech(event.text);
					break;
				case "error":
					setError(event.error);
					// 投票が断られたかもしれないので、応答待ちの投票を取り消す
					setPendingVote(null);
					break;
			}
		};

		const connect = () => {
			const protocol = location.protocol === "https:" ? "wss:" : "ws:";
			// 名前もクエリパラメータも付けず、匿名で接続する
			const ws = new WebSocket(`${protocol}//${location.host}${CREATURE_WS_PATH}`);
			socket = ws;
			socketRef.current = ws;

			ws.addEventListener("open", () => {
				retryCount = 0;
				setStatus("open");
				keepaliveTimer = setInterval(() => ws.send("ping"), KEEPALIVE_INTERVAL_MS);
			});

			ws.addEventListener("message", (e) => {
				if (e.data === "pong") return;
				let event: ServerEvent;
				try {
					event = JSON.parse(e.data);
				} catch {
					return;
				}
				setNow(Date.now());
				handleEvent(event);
			});

			ws.addEventListener("close", (e) => {
				clearInterval(keepaliveTimer);
				if (socketRef.current === ws) socketRef.current = null;
				if (disposed) return;
				// 切れた接続からは応答が届かないので、応答待ちの投票を取り消す
				setPendingVote(null);
				// サーバーに拒否された接続は、つなぎ直しても同じ結果になるので諦める
				if (e.code === POLICY_VIOLATION) {
					setStatus("rejected");
					setRejectReason(e.reason);
					return;
				}
				setStatus("reconnecting");
				const delay = Math.min(1000 * 2 ** retryCount, MAX_RETRY_DELAY_MS);
				retryCount++;
				retryTimer = setTimeout(connect, delay);
			});
		};

		connect();

		return () => {
			disposed = true;
			clearTimeout(retryTimer);
			clearInterval(keepaliveTimer);
			socket?.close();
		};
	}, []);

	// 「〇分前」や稼働時間の表示を、時間の経過に合わせて更新する
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), CLOCK_INTERVAL_MS);
		return () => clearInterval(timer);
	}, []);

	// エラー表示は数秒で消す
	useEffect(() => {
		if (!error) return;
		const timer = setTimeout(() => setError(""), 5000);
		return () => clearTimeout(timer);
	}, [error]);

	// pong! の表示も少しだけ出して消す
	useEffect(() => {
		if (!pong) return;
		const timer = setTimeout(() => setPong(null), 2500);
		return () => clearTimeout(timer);
	}, [pong]);

	// サーバーの間隔の制限に引っかからないよう、送信後しばらくその操作のボタンを止める
	function startCooldown(action: ActionType) {
		const until = cooldownEnd(action);
		setCooldowns((prev) => ({ ...prev, [action]: until }));
		setTimeout(() => {
			setCooldowns((prev) => (prev[action] === until ? { ...prev, [action]: 0 } : prev));
		}, ACTION_INTERVAL_MS[action]);
	}

	function sendEvent(event: ClientEvent, action: ActionType): boolean {
		const socket = socketRef.current;
		if (!socket || socket.readyState !== WebSocket.OPEN || cooldowns[action] > 0) return false;
		socket.send(JSON.stringify(event));
		startCooldown(action);
		return true;
	}

	function handlePart(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		// サーバーと同じ規則で先に確かめ、だめな理由をすぐに伝える
		const text = normalizePartText(partText);
		if (!text) {
			setError(`周辺機器の名前は1〜${MAX_PART_TEXT_LENGTH}文字で入力してください`);
			return;
		}
		if (isReservedPartText(text)) {
			setError("その名前の周辺機器は挿せません");
			return;
		}
		if (sendEvent({ type: "part", slot, text, color }, "part")) setPartText("");
	}

	function handlePacket(e: React.FormEvent<HTMLFormElement>) {
		e.preventDefault();
		const text = normalizePacketText(packetText);
		if (!text) {
			setError(`パケットは1〜${MAX_PACKET_TEXT_LENGTH}文字で入力してください`);
			return;
		}
		if (sendEvent({ type: "packet", text }, "packet")) setPacketText("");
	}

	function handlePing() {
		sendEvent({ type: "ping" }, "ping");
	}

	// 送った時点では応答待ちにするだけで、ブラウザに覚えるのはサーバーが受け付けてから
	function handleVote(partId: number) {
		if (voted.includes(partId) || pendingVote !== null) return;
		if (sendEvent({ type: "vote", partId }, "vote")) setPendingVote(partId);
	}

	const connected = status === "open";
	const parts = creature?.parts ?? [];
	// 表情の決め方は CreatureFigure の上に書いてある
	const mood: Mood =
		online >= LIVELY_ONLINE ? "lively" : online <= 1 ? "sleepy" : "normal";
	const heavy = parts.length >= HEAVY_PARTS;
	// load は直近10分の活動ログの件数
	const load = creature
		? creature.activityLog.filter((e) => now - Date.parse(e.createdAt) < LOAD_WINDOW_MS)
				.length
		: 0;
	const memoryPercent = Math.min(100, (parts.length / MAX_PARTS) * 100);

	const statusLabel = {
		connecting: "接続中…",
		open: `オンライン ${online}人`,
		reconnecting: "切断されました。再接続しています…",
		rejected: rejectReason || "接続できませんでした",
	}[status];

	const buttonClass =
		"px-6 py-2 bg-zinc-800 text-white rounded-lg text-sm hover:bg-zinc-700 transition-colors cursor-pointer disabled:bg-zinc-300 disabled:cursor-not-allowed";
	const inputClass =
		"border border-zinc-300 rounded-lg px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-zinc-400";

	return (
		<div className="space-y-12">
			<div>
				<p className="flex items-center gap-2 mb-3 text-sm text-zinc-500">
					<span
						className={`w-2 h-2 rounded-full ${connected ? "bg-green-500" : "bg-zinc-300"}`}
					/>
					{statusLabel}
				</p>

				<section
					aria-label="ステージ"
					className="rounded-2xl bg-zinc-900 text-zinc-100 p-4 sm:p-6"
				>
					<p
						aria-live="polite"
						className="mx-auto max-w-md min-h-10 rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-2 font-mono text-sm break-words"
					>
						{speech || `……（${CREATURE_NAME}は静かに点滅している）`}
					</p>

					{creature ? (
						<CreatureFigure
							parts={parts}
							generation={creature.generation}
							version={creature.version}
							mood={mood}
							heavy={heavy}
						/>
					) : (
						<div className="aspect-[480/340] flex items-center justify-center text-sm text-zinc-400">
							{statusLabel}
						</div>
					)}

					{creature && (
						<dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-3 font-mono text-xs">
							<Stat label="version" value={creature.version} />
							<Stat label="uptime" value={formatUptime(creature.bornAt, now)} />
							<Stat label="connections" value={String(online)} />
							<div>
								<dt className="text-zinc-500">memory</dt>
								<dd className="mt-1 flex items-center gap-2">
									<span className="flex-1 h-2 rounded-full bg-zinc-700 overflow-hidden">
										<span
											className={`block h-full ${heavy ? "bg-amber-400" : "bg-cyan-400"}`}
											style={{ width: `${memoryPercent}%` }}
										/>
									</span>
									{parts.length}/{MAX_PARTS}
								</dd>
							</div>
							<Stat label="load" value={`${load}件 / 10分`} />
							<Stat label="ping" value={String(creature.pingTotal)} />
						</dl>
					)}
				</section>

				<p className="h-5 mt-1 text-xs text-red-500">{error}</p>
			</div>

			<section>
				<h2 className="text-xl font-semibold mb-3">覚えた言葉</h2>
				{!creature || creature.words.length === 0 ? (
					<p className="text-sm text-zinc-400">
						パケットで言葉を送ると、ここに並びます
					</p>
				) : (
					<ul className="flex flex-wrap gap-2">
						{creature.words.map((word) => (
							<li
								key={word.word}
								className="px-2.5 py-1 rounded-full bg-zinc-100 text-sm text-zinc-700 break-all"
							>
								{word.word}
								<span className="ml-1 text-xs text-zinc-400">×{word.count}</span>
							</li>
						))}
					</ul>
				)}
			</section>

			<section className="space-y-6">
				<form
					onSubmit={handlePart}
					className="border border-zinc-200 rounded-lg p-4 space-y-3"
				>
					<h2 className="font-semibold">周辺機器を挿す</h2>
					<p className="text-xs text-zinc-500">
						1人10分に1つまで挿せます。形は名前と場所から自動で決まります
					</p>
					<div className="flex flex-wrap gap-2">
						<select
							value={slot}
							onChange={(e) => {
								if (isSlot(e.target.value)) setSlot(e.target.value);
							}}
							aria-label="挿す場所"
							className={inputClass}
						>
							{SLOTS.map((value) => (
								<option key={value} value={value}>
									{SLOT_LABELS[value]}
								</option>
							))}
						</select>
						<input
							value={partText}
							onChange={(e) => setPartText(e.target.value)}
							maxLength={MAX_PART_TEXT_LENGTH}
							placeholder="例: 小さいドア"
							aria-label="周辺機器の名前"
							className={`flex-1 min-w-0 ${inputClass}`}
						/>
					</div>
					<fieldset>
						<legend className="text-xs text-zinc-500 mb-2">色</legend>
						<div className="flex flex-wrap gap-3">
							{COLORS.map((value) => (
								<label key={value} className="cursor-pointer">
									<input
										type="radio"
										name="part-color"
										value={value}
										checked={color === value}
										onChange={() => setColor(value)}
										className="peer sr-only"
									/>
									<span
										aria-hidden="true"
										className="block w-7 h-7 rounded-full ring-offset-2 peer-checked:ring-2 peer-checked:ring-zinc-800 peer-focus-visible:ring-2 peer-focus-visible:ring-zinc-400"
										style={{ backgroundColor: COLOR_HEX[value] }}
									/>
									<span className="sr-only">{COLOR_LABELS[value]}</span>
								</label>
							))}
						</div>
					</fieldset>
					<div className="flex flex-wrap items-center gap-3">
						<button
							type="submit"
							disabled={!connected || !partText.trim() || cooldowns.part > 0}
							className={buttonClass}
						>
							挿す
						</button>
						{cooldowns.part > 0 && (
							<span className="text-xs text-zinc-500">
								次は {formatClock(cooldowns.part)} ごろに挿せます
							</span>
						)}
					</div>
				</form>

				<div className="grid gap-6 sm:grid-cols-2">
					<form
						onSubmit={handlePacket}
						className="border border-zinc-200 rounded-lg p-4 space-y-3"
					>
						<h2 className="font-semibold">パケットを送る</h2>
						<p className="text-xs text-zinc-500">
							送った言葉を{CREATURE_NAME}が覚えます。1分に1回まで
						</p>
						<input
							value={packetText}
							onChange={(e) => setPacketText(e.target.value)}
							maxLength={MAX_PACKET_TEXT_LENGTH}
							placeholder="言葉を入力"
							aria-label="パケットの言葉"
							className={`w-full ${inputClass}`}
						/>
						<button
							type="submit"
							disabled={!connected || !packetText.trim() || cooldowns.packet > 0}
							className={buttonClass}
						>
							送信
						</button>
					</form>

					<div className="border border-zinc-200 rounded-lg p-4 space-y-3">
						<h2 className="font-semibold">ping を送る</h2>
						<p className="text-xs text-zinc-500">
							{CREATURE_NAME}が起きているか確かめます。30秒に1回まで
						</p>
						<div className="flex items-center gap-4">
							<button
								type="button"
								onClick={handlePing}
								disabled={!connected || cooldowns.ping > 0}
								className={buttonClass}
							>
								ping
							</button>
							{pong && (
								<span
									key={pong.id}
									className="font-mono text-sm text-cyan-700 motion-safe:animate-bounce"
								>
									pong! ({pong.total})
								</span>
							)}
						</div>
					</div>
				</div>
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-1">
					挿さっている周辺機器
					<span className="ml-2 text-sm font-normal text-zinc-500">
						{parts.length}/{MAX_PARTS}
					</span>
				</h2>
				<p className="text-sm text-zinc-500 mb-4">
					世代交代のとき、「残したい」の票が入ったものから多い順に{KEEP_PARTS_ON_REBOOT}
					つまでが次の世代に引き継がれます
				</p>
				{parts.length === 0 ? (
					<p className="text-sm text-zinc-400">まだ何も挿さっていません</p>
				) : (
					<ul className="max-h-96 overflow-y-auto divide-y divide-zinc-200 border border-zinc-200 rounded-lg">
						{[...parts].reverse().map((part) => {
							// 応答待ちの間も「投票済み」と表示し、断られたら元に戻す
							const hasVoted = voted.includes(part.id) || pendingVote === part.id;
							return (
								<li key={part.id} className="flex items-center gap-3 px-4 py-2">
									<span
										aria-hidden="true"
										className="w-3 h-3 rounded-full shrink-0"
										style={{ backgroundColor: COLOR_HEX[part.color] }}
									/>
									<div className="flex-1 min-w-0">
										<p className="text-sm text-zinc-800 break-words">{part.text}</p>
										<p className="text-xs text-zinc-500">
											{SLOT_LABELS[part.slot]}・{SHAPE_LABELS[part.shape]}・
											{COLOR_LABELS[part.color]}
										</p>
									</div>
									<button
										type="button"
										onClick={() => handleVote(part.id)}
										disabled={!connected || hasVoted || cooldowns.vote > 0}
										aria-label={`『${part.text}』を残したい（${part.keepVotes}票）`}
										className="shrink-0 px-3 py-1 rounded-lg text-xs border border-zinc-300 hover:bg-zinc-100 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
									>
										{hasVoted ? "投票済み" : "残したい"} {part.keepVotes}
									</button>
								</li>
							);
						})}
					</ul>
				)}
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-4">活動ログ</h2>
				{!creature || creature.activityLog.length === 0 ? (
					<p className="text-sm text-zinc-400">まだ記録はありません</p>
				) : (
					<ul className="space-y-1.5 font-mono text-xs text-zinc-700">
						{creature.activityLog.slice(0, VISIBLE_LOG_SIZE).map((entry) => (
							<li key={entry.id} className="break-words">
								<span className="text-zinc-400">{formatAgo(entry.createdAt, now)}:</span>{" "}
								{entry.text}
							</li>
						))}
					</ul>
				)}
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-4">リリースノート</h2>
				{!creature ? (
					<p className="text-sm text-zinc-400">まだ記録はありません</p>
				) : creature.archives.length === 0 ? (
					<p className="text-sm text-zinc-400">
						まだ世代交代はありません。今の {creature.version} が最初のリリースです
					</p>
				) : (
					<ul className="divide-y divide-zinc-200 border border-zinc-200 rounded-lg">
						{creature.archives.map((archive) => (
							<li key={archive.id} className="px-4 py-3">
								<p className="font-mono font-semibold">{archive.version}</p>
								<p className="mt-0.5 text-xs text-zinc-500">
									{formatDate(archive.bornAt)} 〜 {formatDate(archive.endedAt)}・周辺機器{" "}
									{archive.partCount}個・ping {archive.pingTotal}回
								</p>
							</li>
						))}
					</ul>
				)}
			</section>

			{process.env.NODE_ENV === "development" && !connected && (
				<p className="text-xs text-zinc-400">
					next dev ではポンの部屋に接続できません。npm run preview
					で確認してください。
				</p>
			)}
		</div>
	);
}

function Stat({ label, value }: { label: string; value: string }) {
	return (
		<div>
			<dt className="text-zinc-500">{label}</dt>
			<dd className="mt-1">{value}</dd>
		</div>
	);
}

// ---- ステージの絵 ----

// SVG の座標系の大きさと、本体の楕円の位置と大きさ
const VIEW_WIDTH = 480;
const VIEW_HEIGHT = 340;
const BODY = { cx: 240, cy: 170, rx: 92, ry: 76 };
type Body = typeof BODY;
// 周辺機器の図形の長さ（拡大縮小する前）
const PART_LENGTH = 34;
const INK = "#18181b";

// 世代ごとに変わる体の色。v1.0 は黄色
const BODY_COLORS = ["#facc15", "#22d3ee", "#a3e635", "#f472b6", "#fb923c", "#c084fc"];

// 周辺機器を取り付ける位置。本体の中心から見た角度（度。右が0で、時計回りに増える）、
// その角度の前後に散らす幅、楕円の半径の何倍の位置に付けるか、図形の大きさの倍率。
// 背中は左右の肩の後ろに分けて付け、おなかは体の内側に小さく付ける
const SLOT_ANCHORS: Record<
	Slot,
	{ angles: number[]; spread: number; radius: number; scale: number }
> = {
	head: { angles: [-90], spread: 70, radius: 1, scale: 1 },
	back: { angles: [-145, -35], spread: 30, radius: 0.95, scale: 1.1 },
	belly: { angles: [90], spread: 120, radius: 0.45, scale: 0.55 },
	left: { angles: [180], spread: 50, radius: 1, scale: 1 },
	right: { angles: [0], spread: 50, radius: 1, scale: 1 },
	feet: { angles: [90], spread: 60, radius: 1, scale: 0.9 },
};

type Placement = { part: Part; x: number; y: number; angle: number; size: number };

// 周辺機器の位置を決める。同じ場所に挿したものが重ならないよう、
// 番号のハッシュで角度と大きさを少しずつずらす。番号が同じならいつも同じ位置になる
function placePart(part: Part, body: Body): Placement {
	const anchor = SLOT_ANCHORS[part.slot];
	const hash = hashString(`part:${part.id}`);
	const base = anchor.angles[hash % anchor.angles.length];
	const angle = base + (((hash >>> 8) % 1000) / 1000 - 0.5) * anchor.spread;
	const size = anchor.scale * (0.85 + (((hash >>> 18) % 100) / 100) * 0.3);
	const rad = (angle * Math.PI) / 180;
	return {
		part,
		angle,
		size,
		x: body.cx + body.rx * anchor.radius * Math.cos(rad),
		y: body.cy + body.ry * anchor.radius * Math.sin(rad),
	};
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// ステージに出す名前は短く切る。全文は図形の title と一覧に出す
function shortLabel(text: string): string {
	const chars = Array.from(graphemes.segment(text), (s) => s.segment);
	if (chars.length <= MAX_LABEL_CHARS) return text;
	return `${chars.slice(0, MAX_LABEL_CHARS - 1).join("")}…`;
}

// ポンの表情の決め方
// - 目: 在室数が5人以上なら大きく見開いた元気な目、1人以下（自分だけ）なら半分閉じた眠そうな目、
//   それ以外はふつうの目
// - 口: 周辺機器が50個以上なら重そうな波線の口。そうでなければ目と同じ3段階で、
//   元気なら大きく開けた口、眠そうなら小さく開けた口、ふつうならにっこりした口
// - 周辺機器が50個以上なら、汗をかかせ、体を少しつぶして低くする
// - 在室数が5人以上なら、体の後ろの光をゆっくり点滅させる。1人以下なら「z z」を出す
function CreatureFigure({
	parts,
	generation,
	version,
	mood,
	heavy,
}: {
	parts: Part[];
	generation: number;
	version: string;
	mood: Mood;
	heavy: boolean;
}) {
	const body: Body = heavy ? { ...BODY, cy: BODY.cy + 6, ry: BODY.ry * 0.9 } : BODY;
	const bodyColor = BODY_COLORS[(generation - 1) % BODY_COLORS.length];
	// 古いものから順に描き、新しいものほど手前に来るようにする
	const placed = parts.slice(-MAX_PARTS).map((part) => placePart(part, body));
	const behind = placed.filter((p) => p.part.slot === "back");
	const front = placed.filter((p) => p.part.slot !== "back");
	const labeled = placed.slice(-LABELED_PARTS);

	return (
		<svg
			viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
			role="img"
			aria-label={`${CREATURE_NAME} ${version}。周辺機器 ${parts.length}個`}
			className="w-full h-auto"
		>
			{mood === "lively" && (
				<ellipse
					cx={body.cx}
					cy={body.cy}
					rx={body.rx + 24}
					ry={body.ry + 24}
					fill={bodyColor}
					opacity={0.18}
					className="motion-safe:animate-pulse"
				/>
			)}
			{behind.map((p) => (
				<PlacedPart key={p.part.id} placement={p} />
			))}
			<ellipse cx={body.cx} cy={body.cy} rx={body.rx} ry={body.ry} fill={bodyColor} />
			<Face body={body} mood={mood} heavy={heavy} />
			{front.map((p) => (
				<PlacedPart key={p.part.id} placement={p} />
			))}
			{labeled.map((p) => (
				<PartLabel key={p.part.id} placement={p} />
			))}
		</svg>
	);
}

function PlacedPart({ placement }: { placement: Placement }) {
	const { part, x, y, angle, size } = placement;
	return (
		<g
			transform={`translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${angle.toFixed(1)}) scale(${size.toFixed(2)})`}
		>
			<title>{`${SLOT_LABELS[part.slot]}: ${part.text}`}</title>
			<PartShape shape={part.shape} fill={COLOR_HEX[part.color]} />
		</g>
	);
}

// 形ごとの図形。原点から右（+x）へ伸びる向きで描き、PlacedPart で回して外向きにする
function PartShape({ shape, fill }: { shape: Shape; fill: string }) {
	const L = PART_LENGTH;
	switch (shape) {
		case "antenna":
			return (
				<>
					<line x1={0} y1={0} x2={L} y2={0} stroke={fill} strokeWidth={3} strokeLinecap="round" />
					<circle cx={L} cy={0} r={5} fill={fill} stroke={INK} strokeWidth={1} />
				</>
			);
		case "cable":
			return (
				<>
					<path d={`M0 0 Q${L / 2} -14 ${L - 4} 0`} fill="none" stroke={fill} strokeWidth={3} />
					<rect x={L - 6} y={-4} width={9} height={8} rx={1.5} fill={fill} stroke={INK} strokeWidth={1} />
				</>
			);
		case "wing":
			return (
				<path
					d={`M0 0 C8 -20 ${L - 6} -22 ${L + 2} -6 C${L - 8} 2 12 8 0 0 Z`}
					fill={fill}
					stroke={INK}
					strokeWidth={1}
				/>
			);
		case "horn":
			return (
				<path
					d={`M0 -7 Q${L * 0.55} -5 ${L} 0 Q${L * 0.55} 5 0 7 Z`}
					fill={fill}
					stroke={INK}
					strokeWidth={1}
				/>
			);
		case "spike":
			return (
				<path
					d={`M0 -9 L${L * 0.45} -6 L${L * 0.3} -2 L${L} 0 L${L * 0.3} 2 L${L * 0.45} 6 L0 9 Z`}
					fill={fill}
					stroke={INK}
					strokeWidth={1}
				/>
			);
		case "fin":
			return (
				<path
					d={`M0 -11 C${L * 0.5} -11 ${L} -6 ${L} 2 C${L * 0.6} 2 ${L * 0.3} 6 0 11 Z`}
					fill={fill}
					stroke={INK}
					strokeWidth={1}
				/>
			);
	}
}

// 周辺機器の先に名前を出す。文字は回さず、左右どちら側にあるかで揃える位置を変える
function PartLabel({ placement }: { placement: Placement }) {
	const { part, x, y, angle, size } = placement;
	const rad = (angle * Math.PI) / 180;
	const cos = Math.cos(rad);
	const distance = PART_LENGTH * size + 10;
	const anchor = cos > 0.35 ? "start" : cos < -0.35 ? "end" : "middle";
	return (
		<text
			x={(x + cos * distance).toFixed(1)}
			y={(y + Math.sin(rad) * distance + 3).toFixed(1)}
			textAnchor={anchor}
			fontSize={10}
			// おなかの名前は体の上に重なるので、暗い色で書く
			fill={part.slot === "belly" ? INK : "#e4e4e7"}
		>
			{shortLabel(part.text)}
		</text>
	);
}

function Face({ body, mood, heavy }: { body: Body; mood: Mood; heavy: boolean }) {
	const eyeY = body.cy - body.ry * 0.15;
	const eyeDx = body.rx * 0.32;
	const mouthY = body.cy + body.ry * 0.22;
	return (
		<g>
			{[-1, 1].map((side) => (
				<Eye key={side} cx={body.cx + side * eyeDx} cy={eyeY} mood={mood} />
			))}
			{[-1, 1].map((side) => (
				<ellipse
					key={side}
					cx={body.cx + side * body.rx * 0.55}
					cy={mouthY - 4}
					rx={9}
					ry={5}
					fill="#f87171"
					opacity={0.35}
				/>
			))}
			<Mouth cx={body.cx} cy={mouthY} mood={mood} heavy={heavy} />
			{heavy && (
				<>
					<Sweat x={body.cx + body.rx * 0.62} y={body.cy - body.ry * 0.66} />
					<Sweat x={body.cx + body.rx * 0.78} y={body.cy - body.ry * 0.4} />
				</>
			)}
			{mood === "sleepy" && (
				<text
					x={body.cx + body.rx * 0.7}
					y={body.cy - body.ry * 0.8}
					fill="#a1a1aa"
					fontSize={14}
					fontFamily="monospace"
				>
					z z
				</text>
			)}
		</g>
	);
}

function Eye({ cx, cy, mood }: { cx: number; cy: number; mood: Mood }) {
	if (mood === "sleepy") {
		// 下半分だけの目と、まぶたの線
		return (
			<>
				<path d={`M${cx - 9} ${cy} A9 9 0 0 0 ${cx + 9} ${cy} Z`} fill={INK} />
				<line
					x1={cx - 11}
					y1={cy}
					x2={cx + 11}
					y2={cy}
					stroke={INK}
					strokeWidth={2.5}
					strokeLinecap="round"
				/>
			</>
		);
	}
	const r = mood === "lively" ? 12 : 8;
	return (
		<>
			<circle cx={cx} cy={cy} r={r} fill={INK} />
			<circle cx={cx + r * 0.35} cy={cy - r * 0.35} r={r * 0.3} fill="#ffffff" />
		</>
	);
}

function Mouth({
	cx,
	cy,
	mood,
	heavy,
}: {
	cx: number;
	cy: number;
	mood: Mood;
	heavy: boolean;
}) {
	if (heavy) {
		return (
			<path
				d={`M${cx - 14} ${cy} q7 -6 14 0 q7 6 14 0`}
				fill="none"
				stroke={INK}
				strokeWidth={3}
				strokeLinecap="round"
			/>
		);
	}
	if (mood === "lively") {
		return <path d={`M${cx - 14} ${cy - 2} Q${cx} ${cy + 18} ${cx + 14} ${cy - 2} Z`} fill={INK} />;
	}
	if (mood === "sleepy") {
		return <ellipse cx={cx} cy={cy + 2} rx={4} ry={3} fill={INK} />;
	}
	return (
		<path
			d={`M${cx - 10} ${cy} Q${cx} ${cy + 10} ${cx + 10} ${cy}`}
			fill="none"
			stroke={INK}
			strokeWidth={3}
			strokeLinecap="round"
		/>
	);
}

function Sweat({ x, y }: { x: number; y: number }) {
	return (
		<path
			d={`M${x} ${y} C${x - 7} ${y + 9} ${x - 5} ${y + 15} ${x} ${y + 15} C${x + 5} ${y + 15} ${x + 7} ${y + 9} ${x} ${y} Z`}
			fill="#7dd3fc"
		/>
	);
}

// ---- 表示用の小さな関数 ----

// 誕生からの経過時間を「3日 4時間」の形にする
function formatUptime(bornAt: string, now: number): string {
	const elapsed = Math.max(0, now - Date.parse(bornAt));
	const days = Math.floor(elapsed / DAY_MS);
	const hours = Math.floor((elapsed % DAY_MS) / HOUR_MS);
	return `${days}日 ${hours}時間`;
}

// 「3分前」の形にする
function formatAgo(createdAt: string, now: number): string {
	const minutes = Math.floor((now - Date.parse(createdAt)) / 60_000);
	if (minutes < 1) return "たった今";
	if (minutes < 60) return `${minutes}分前`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}時間前`;
	return `${Math.floor(hours / 24)}日前`;
}

// "YYYY-MM-DD"
function formatDate(value: string): string {
	return formatDateTime(value).slice(0, 10);
}

// "HH:mm"
function formatClock(value: number): string {
	return formatDateTime(value).slice(-5);
}
