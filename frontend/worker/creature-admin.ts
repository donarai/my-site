import { readAccessConfig, verifyAdminToken } from "./access";
import type { AdminResult } from "./chat-protocol";
import { CREATURE_ADMIN_API_PREFIX } from "./creature-protocol";
import { CREATURE_HOME } from "./creature-room";
import { isSameOrigin, json } from "./http";

// 締め出しで選べる長さ。チャットと同じく1時間、1日、30日
const BAN_MINUTES = new Set([60, 24 * 60, 30 * 24 * 60]);
// 消す言葉として受け付ける長さの上限。保存している言葉は30文字までなので、余裕を持たせる
const MAX_WORD_LENGTH = 100;

// ポンの管理画面から呼ばれる API。作りはチャットの管理 API（admin.ts）と同じで、
// /admin 以下は Cloudflare Access で守り、さらにここでトークンを検証する二重の構えにしている
export async function handleCreatureAdmin(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	const config = readAccessConfig(env);
	if (!config) return json({ error: "管理機能が設定されていません" }, 403);

	const email = await verifyAdminToken(
		request.headers.get("Cf-Access-Jwt-Assertion"),
		config,
	);
	if (!email) return json({ error: "管理者として認証されていません" }, 403);

	const action = new URL(request.url).pathname.slice(CREATURE_ADMIN_API_PREFIX.length);
	const room = env.CREATURE_ROOM.getByName(CREATURE_HOME);

	if (request.method === "GET" && action === "/state") {
		return json(await room.adminState());
	}

	if (request.method !== "POST") return json({ error: "許可されていない操作です" }, 405);

	// 管理者がログインしたブラウザに、ほかのサイトから操作を送り込ませる攻撃（CSRF）を防ぐ。
	// JSON での送信を必須にすると、ほかのサイトのフォームからは送れなくなる
	const contentType = request.headers.get("Content-Type") ?? "";
	if (!isSameOrigin(request) || !contentType.startsWith("application/json")) {
		return json({ error: "許可されていない送信元です" }, 403);
	}

	let body: Record<string, unknown>;
	try {
		const parsed: unknown = await request.json();
		if (typeof parsed !== "object" || parsed === null) throw new Error();
		body = parsed as Record<string, unknown>;
	} catch {
		return json({ error: "送信内容が不正です" }, 400);
	}

	switch (action) {
		case "/parts/delete": {
			const id = Number(body.id);
			if (!Number.isSafeInteger(id)) return json({ error: "周辺機器の指定が不正です" }, 400);
			return result(await room.adminDeletePart(id));
		}
		case "/words/delete": {
			const word = body.word;
			if (typeof word !== "string" || word.length === 0 || word.length > MAX_WORD_LENGTH) {
				return json({ error: "言葉の指定が不正です" }, 400);
			}
			return result(await room.adminDeleteWord(word));
		}
		case "/bans": {
			// 締め出す相手は、その人が挿した周辺機器の番号で指定する
			const partId = Number(body.partId);
			const minutes = Number(body.minutes);
			if (!Number.isSafeInteger(partId) || !BAN_MINUTES.has(minutes)) {
				return json({ error: "締め出しの指定が不正です" }, 400);
			}
			return result(await room.adminBan(partId, minutes));
		}
		case "/bans/delete": {
			const ipKey = body.ipKey;
			if (typeof ipKey !== "string" || ipKey.length === 0 || ipKey.length > 64) {
				return json({ error: "解除する対象が不正です" }, 400);
			}
			return result(await room.adminUnban(ipKey));
		}
		case "/reboot":
			return result(await room.adminReboot());
		default:
			return json({ error: "見つかりません" }, 404);
	}
}

function result(value: AdminResult): Response {
	return value.ok ? json(value) : json(value, 400);
}
