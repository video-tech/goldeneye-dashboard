// Pure logic for meta-creatives: what is inside an ad's creative, and whether it repeats an older ad.
// No network and no database, so it runs under node (parse.test.mjs).

import { fnv64 } from "../meta-sync/parse.ts";

export interface Creative {
    kind: "image" | "video" | "carousel" | "mixed" | "unknown";
    visual_keys: string[];   // "i:<image hash>", "v:<video id>", or "p:<post id>" when nothing else is known
    texts: string[];         // every primary text and headline, normalized
    headline: string | null; // the first headline, as written
    body: string | null;     // the first primary text, as written
}

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const written = (s: unknown): string | null => {
    const t = String(s ?? "").trim();
    return t && !t.includes("{{") ? t : null;
};

export function parseCreative(c: any): Creative {
    const feed = c?.asset_feed_spec ?? {};
    const story = c?.object_story_spec ?? {};
    const link = story.link_data ?? {};
    const video = story.video_data ?? {};
    const cards = arr(link.child_attachments);

    const videos = new Set<string>();
    const images = new Set<string>();
    for (const v of arr(feed.videos)) if (v?.video_id) videos.add(String(v.video_id));
    if (c?.video_id) videos.add(String(c.video_id));
    if (video.video_id) videos.add(String(video.video_id));
    for (const card of cards) {
        if (card?.video_id) videos.add(String(card.video_id));
        else if (card?.image_hash) images.add(String(card.image_hash));
    }
    for (const i of arr(feed.images)) if (i?.hash) images.add(String(i.hash));
    if (link.image_hash) images.add(String(link.image_hash));
    if (story.photo_data?.image_hash) images.add(String(story.photo_data.image_hash));
    // On a video ad the creative's own image_hash is the video's cover, not a second picture
    if (c?.image_hash && !videos.size) images.add(String(c.image_hash));

    const keys = [...[...images].map((h) => `i:${h}`), ...[...videos].map((v) => `v:${v}`)].sort();
    const postId = c?.effective_object_story_id ?? c?.object_story_id;
    if (!keys.length && postId) keys.push(`p:${postId}`);

    const bodies = [c?.body, link.message, video.message, ...arr(feed.bodies).map((b) => b?.text)];
    const titles = [c?.title, link.name, video.title, ...arr(feed.titles).map((t) => t?.text), ...cards.map((x) => x?.name)];
    const texts = [...new Set([...bodies, ...titles].map(written).filter(Boolean).map(norm))].sort();

    const kind = cards.length > 1 ? "carousel"
        : videos.size && images.size ? "mixed"
        : videos.size ? "video"
        : images.size ? "image"
        : "unknown";

    return {
        kind,
        visual_keys: keys,
        texts,
        headline: titles.map(written).find(Boolean) ?? null,
        body: bodies.map(written).find(Boolean) ?? null,
    };
}

// Changes when the pictures or the wording change, not when Meta hands a copy a new creative id
export function signatureOf(c: Creative): string {
    return fnv64(JSON.stringify([c.visual_keys, c.texts]));
}

// "Image 2 - Copy 3" and "Image 2 - Copy" are the same family
export function baseName(name: unknown): string {
    return norm(name).replace(/(\s*[-–]\s*copy(\s*\d+)?|\s+copy(\s*\d+)?)+$/g, "").trim();
}

export type Origin =
    | "brand_new"     // pictures and wording never used before in this account
    | "new_wording"   // every picture used before, some wording new
    | "new_visual"    // every picture new, wording all used before
    | "partly_new"    // some pictures new, some used before
    | "recombined"    // nothing new, but not in this combination
    | "duplicate"     // same pictures as an older ad, and no wording it didn't have
    | "unknown";      // nothing to compare

export interface AdIn { ad_id: string; ad_name: string | null; created_time: string | null; visual_keys: string[]; texts: string[] }
export interface Verdict { ad_id: string; origin: Origin; origin_ad_id: string | null; possible_match: boolean }

// Each ad against every ad created before it in the same account. Only meaningful once the whole
// account is loaded: a missing old ad would make its copies look new.
export function classify(ads: AdIn[]): Verdict[] {
    const time = (a: AdIn) => Date.parse(a.created_time ?? "") || 0;
    const ordered = [...ads].sort((a, b) => time(a) - time(b) || a.ad_id.localeCompare(b.ad_id));
    const firstVisual = new Map<string, string>();
    const seenTexts = new Set<string>();
    const byVisualSet = new Map<string, { ad_id: string; texts: Set<string> }[]>();
    const names = new Set<string>();

    return ordered.map((ad) => {
        const set = ad.visual_keys.join(",");
        const base = baseName(ad.ad_name);
        let v: Verdict = { ad_id: ad.ad_id, origin: "unknown", origin_ad_id: null, possible_match: false };
        if (ad.visual_keys.length) {
            const fresh = ad.visual_keys.filter((k) => !firstVisual.has(k));
            const freshText = ad.texts.filter((t) => !seenTexts.has(t));
            const twin = (byVisualSet.get(set) ?? []).find((p) => ad.texts.every((t) => p.texts.has(t)));
            const usedIn = ad.visual_keys.map((k) => firstVisual.get(k)).find(Boolean) ?? null;
            if (twin) v = { ...v, origin: "duplicate", origin_ad_id: twin.ad_id };
            else if (!fresh.length) v = { ...v, origin: freshText.length ? "new_wording" : "recombined", origin_ad_id: usedIn };
            else if (fresh.length < ad.visual_keys.length) v = { ...v, origin: "partly_new", origin_ad_id: usedIn };
            else {
                v = { ...v, origin: freshText.length || !ad.texts.length ? "brand_new" : "new_visual" };
                // A new file under an old ad's name may be that picture cropped or uploaded again
                v.possible_match = !!base && names.has(base);
            }
            for (const k of ad.visual_keys) if (!firstVisual.has(k)) firstVisual.set(k, ad.ad_id);
            for (const t of ad.texts) seenTexts.add(t);
            const list = byVisualSet.get(set) ?? [];
            list.push({ ad_id: ad.ad_id, texts: new Set(ad.texts) });
            byVisualSet.set(set, list);
        }
        if (base) names.add(base);
        return v;
    });
}

// The model's description, held to one short plain line
export function cleanDescription(s: unknown): string | null {
    const t = String(s ?? "").replace(/[\r\n]+/g, " ").replace(/["<>]/g, "").replace(/\s+/g, " ").trim().replace(/\.$/, "");
    if (!t || t.length > 160) return null;
    return t[0].toLowerCase() + t.slice(1);
}
