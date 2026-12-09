import type { Metadata } from "next";
import CreatureView from "./creature-view";

export const metadata: Metadata = {
	title: "Creature | Don Araiのサイト",
};

export default function CreaturePage() {
	return (
		<main className="max-w-3xl mx-auto px-6 py-16 fade-in">
			<h1 className="text-3xl font-bold mb-2">サーバーの住人</h1>
			<p className="text-zinc-500 mb-12">
				donarai.com のサーバーの中に住んでいる『ポン』を、みんなで育てる場所です
			</p>
			<CreatureView />
		</main>
	);
}
