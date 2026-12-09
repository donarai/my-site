"use client";

import { useCallback, useEffect, useState } from "react";
import { formatDateTime } from "@/lib/date";
import {
	COLOR_HEX,
	COLOR_LABELS,
	CREATURE_ADMIN_API_PREFIX,
	MAX_PARTS,
	SHAPE_LABELS,
	SLOT_LABELS,
	type CreatureAdminState,
} from "@/worker/creature-protocol";

const BAN_OPTIONS = [
	{ minutes: 60, label: "1時間" },
	{ minutes: 24 * 60, label: "1日" },
	{ minutes: 30 * 24 * 60, label: "30日" },
];

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function callApi<T>(path: string, body?: object): Promise<ApiResult<T>> {
	try {
		const res = await fetch(`${CREATURE_ADMIN_API_PREFIX}${path}`, {
			method: body ? "POST" : "GET",
			headers: body ? { "Content-Type": "application/json" } : undefined,
			body: body ? JSON.stringify(body) : undefined,
			cache: "no-store",
		});
		const data: unknown = await res.json().catch(() => ({}));
		if (!res.ok) {
			const message = (data as { error?: unknown }).error;
			return {
				ok: false,
				error: typeof message === "string" ? message : `エラー ${res.status}`,
			};
		}
		return { ok: true, data: data as T };
	} catch {
		// Access のログイン期限が切れると、ログイン画面への転送で通信が失敗する
		return {
			ok: false,
			error: "通信に失敗しました。ページを再読み込みして、ログインし直してください",
		};
	}
}

export default function AdminPanel() {
	const [state, setState] = useState<CreatureAdminState | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [banMinutes, setBanMinutes] = useState(BAN_OPTIONS[0].minutes);

	const applyState = useCallback((result: ApiResult<CreatureAdminState>) => {
		if (result.ok) {
			setState(result.data);
			setError("");
		} else {
			setError(result.error);
		}
	}, []);

	const load = useCallback(async () => {
		applyState(await callApi<CreatureAdminState>("/state"));
	}, [applyState]);

	// 最初の表示で一覧を読み込む。結果が届いてから state を更新する
	useEffect(() => {
		callApi<CreatureAdminState>("/state").then(applyState);
	}, [applyState]);

	async function act(path: string, body: object, confirmMessage?: string) {
		if (confirmMessage && !window.confirm(confirmMessage)) return false;
		setBusy(true);
		const result = await callApi(path, body);
		setBusy(false);
		if (!result.ok) {
			setError(result.error);
			return false;
		}
		await load();
		return true;
	}

	const buttonClass =
		"px-3 py-1 rounded-lg text-xs border border-zinc-300 hover:bg-zinc-100 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";

	return (
		<div className="space-y-12">
			{error && (
				<p className="text-sm text-red-600 border border-red-200 bg-red-50 rounded-lg px-4 py-3">
					{error}
				</p>
			)}

			<section>
				<div className="flex items-center justify-between mb-4">
					<h2 className="text-xl font-semibold">今の世代</h2>
					<button type="button" onClick={load} className={buttonClass}>
						再読み込み
					</button>
				</div>
				{!state ? (
					<p className="text-sm text-zinc-400">
						{error ? "表示できません" : "読み込み中…"}
					</p>
				) : (
					<p className="text-sm text-zinc-600">
						<span className="font-mono font-semibold">{state.version}</span>・
						{formatDateTime(state.bornAt)} に誕生・周辺機器 {state.parts.length}/
						{MAX_PARTS}・ping {state.pingTotal}回・オンライン {state.online}人
					</p>
				)}
			</section>

			<section>
				<div className="flex flex-wrap items-center justify-between gap-2 mb-4">
					<h2 className="text-xl font-semibold">周辺機器</h2>
					<label className="text-xs text-zinc-500">
						締め出す長さ
						<select
							value={banMinutes}
							onChange={(e) => setBanMinutes(Number(e.target.value))}
							className="ml-2 border border-zinc-300 rounded px-2 py-1"
						>
							{BAN_OPTIONS.map((option) => (
								<option key={option.minutes} value={option.minutes}>
									{option.label}
								</option>
							))}
						</select>
					</label>
				</div>
				{!state || state.parts.length === 0 ? (
					<p className="text-sm text-zinc-400">周辺機器はありません</p>
				) : (
					<ul className="divide-y divide-zinc-200 border border-zinc-200 rounded-lg">
						{[...state.parts].reverse().map((part) => (
							<li key={part.id} className="p-4">
								<p className="text-xs text-zinc-500">
									<span
										aria-hidden="true"
										className="inline-block w-2.5 h-2.5 mr-1.5 rounded-full align-middle"
										style={{ backgroundColor: COLOR_HEX[part.color] }}
									/>
									{SLOT_LABELS[part.slot]}・{SHAPE_LABELS[part.shape]}・
									{COLOR_LABELS[part.color]}・残したい {part.keepVotes}
									<span className="ml-2">{formatDateTime(part.createdAt)}</span>
									{part.ipKey && <span className="ml-2 font-mono">{part.ipKey}</span>}
								</p>
								<p className="mt-1 text-sm text-zinc-800 break-words">{part.text}</p>
								<div className="mt-2 flex gap-2">
									<button
										type="button"
										disabled={busy}
										onClick={() =>
											act("/parts/delete", { id: part.id }, "この周辺機器を外しますか？")
										}
										className={buttonClass}
									>
										外す
									</button>
									{part.ipKey && (
										<button
											type="button"
											disabled={busy}
											onClick={() =>
												act(
													"/bans",
													{ partId: part.id, minutes: banMinutes },
													"この周辺機器を挿した人を締め出しますか？",
												)
											}
											className={buttonClass}
										>
											この人を締め出す
										</button>
									)}
								</div>
							</li>
						))}
					</ul>
				)}
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-4">覚えた言葉</h2>
				{!state || state.words.length === 0 ? (
					<p className="text-sm text-zinc-400">言葉はありません</p>
				) : (
					<ul className="divide-y divide-zinc-200 border border-zinc-200 rounded-lg">
						{state.words.map((word) => (
							<li
								key={word.word}
								className="p-4 flex flex-wrap items-center justify-between gap-2"
							>
								<div className="min-w-0">
									<p className="text-sm text-zinc-800 break-words">{word.word}</p>
									<p className="mt-1 text-xs text-zinc-500">
										{word.count}回・最後に届いたのは {formatDateTime(word.lastAt)}
									</p>
								</div>
								<button
									type="button"
									disabled={busy}
									onClick={() =>
										act("/words/delete", { word: word.word }, "この言葉を消しますか？")
									}
									className={buttonClass}
								>
									消す
								</button>
							</li>
						))}
					</ul>
				)}
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-4">締め出し中</h2>
				{!state || state.bans.length === 0 ? (
					<p className="text-sm text-zinc-400">締め出している人はいません</p>
				) : (
					<ul className="divide-y divide-zinc-200 border border-zinc-200 rounded-lg">
						{state.bans.map((ban) => (
							<li
								key={ban.ipKey}
								className="p-4 flex flex-wrap items-center justify-between gap-2"
							>
								<div className="text-xs text-zinc-600">
									<p className="font-mono">{ban.ipKey}</p>
									<p className="mt-1">
										{formatDateTime(ban.until)} まで・{ban.reason}
									</p>
								</div>
								<button
									type="button"
									disabled={busy}
									onClick={() => act("/bans/delete", { ipKey: ban.ipKey })}
									className={buttonClass}
								>
									解除
								</button>
							</li>
						))}
					</ul>
				)}
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-4">リリースノート</h2>
				{!state || state.archives.length === 0 ? (
					<p className="text-sm text-zinc-400">まだ世代交代はありません</p>
				) : (
					<ul className="divide-y divide-zinc-200 border border-zinc-200 rounded-lg">
						{state.archives.map((archive) => (
							<li key={archive.id} className="p-4 text-xs text-zinc-600">
								<span className="font-mono font-semibold text-sm text-zinc-800">
									{archive.version}
								</span>
								<span className="ml-2">
									{formatDateTime(archive.bornAt)} 〜 {formatDateTime(archive.endedAt)}・周辺機器{" "}
									{archive.partCount}個・ping {archive.pingTotal}回
								</span>
							</li>
						))}
					</ul>
				)}
			</section>

			<section>
				<h2 className="text-xl font-semibold mb-4">手動で世代交代</h2>
				<p className="text-sm text-zinc-500 mb-3">
					今の世代をリリースノートに残し、次の世代を始めます。周辺機器が1つもなくても履歴に残します。
					言葉は消え、残したい票の多い周辺機器だけが引き継がれます。元には戻せません。
				</p>
				<button
					type="button"
					disabled={busy}
					onClick={() =>
						act("/reboot", {}, "世代交代します。よろしいですか？")
					}
					className="px-4 py-2 rounded-lg text-sm border border-red-300 text-red-700 hover:bg-red-50 transition-colors cursor-pointer disabled:opacity-50"
				>
					世代交代する
				</button>
			</section>
		</div>
	);
}
