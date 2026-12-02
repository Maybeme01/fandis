/*
 * FanCord — ReadReceipts (إيصالات قراءة بنمط واتساب)
 *
 * ✅ صح واحد رمادي  = الرسالة انرسلت (الطرف الثاني أوفلاين)
 * ✅✅ رمادي        = وصلت له (أونلاين أو أرسلها السيرفر له)
 * ✅✅ أزرق         = شافها (يكتب الآن أو ردّ بعد رسائلي)
 *
 * ديسكورد ما يعطي read receipts حقيقية، فالحالات مبنية على إشارات متاحة:
 * حالة الاتصال (PresenceStore) + TYPING_START + MESSAGE_ACK + ردوده.
 */

import { definePluginSettings } from "@api/Settings";
import { t } from "@utils/esharqI18n";
import { Devs } from "@utils/constants";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, PresenceStore, UserStore } from "@webpack/common";

export const settings = definePluginSettings({
    showForGroups: {
        type: OptionType.BOOLEAN,
        description: t("إظهار الصح أيضاً في رومات المجموعة (Group DM)", "Also show ticks in group DMs"),
        default: false
    }
});

const ST_SENT = 1;
const ST_DELIVERED = 2;
const ST_READ = 3;

const MAX_STATES = 3000;
const MAX_PER_CHANNEL = 60;
const FALLBACK_WINDOW_MS = 15 * 60 * 1000;

// messageId -> { ch, st }
const states = new Map<string, { ch: string; st: number; }>();
// channelId -> ordered messageIds (cap)
const channelMsgs = new Map<string, string[]>();

function myId(): string | undefined {
    return UserStore.getCurrentUser()?.id;
}

function channelType(channelId: string): number | undefined {
    return (ChannelStore.getChannel(channelId) as any)?.type;
}

function isTrackedChannel(channelId: string): boolean {
    const type = channelType(channelId);
    if (type === 1) return true; // DM
    return type === 3 && settings.store.showForGroups; // GROUP_DM
}

function partnerIds(channelId: string): string[] {
    const ch = ChannelStore.getChannel(channelId) as any;
    const me = myId();
    const recips: string[] = ch?.recipients ?? [];
    return recips.filter(id => id !== me);
}

function anyPartnerOnline(channelId: string): boolean {
    for (const pid of partnerIds(channelId)) {
        const s = PresenceStore.getStatus(pid);
        if (s && s !== "offline" && s !== "invisible" && s !== "unknown") return true;
    }
    return false;
}

function remember(channelId: string, messageId: string, st: number) {
    const prev = states.get(messageId);
    states.set(messageId, { ch: channelId, st: prev ? Math.max(prev.st, st) : st });

    let list = channelMsgs.get(channelId);
    if (!list) {
        list = [];
        channelMsgs.set(channelId, list);
    }
    if (!list.includes(messageId)) {
        list.push(messageId);
        if (list.length > MAX_PER_CHANNEL) {
            list.splice(0, list.length - MAX_PER_CHANNEL);
        }
    }
    if (states.size > MAX_STATES) {
        const oldest = states.keys().next().value;
        if (oldest) states.delete(oldest);
    }
}

function markChannelRead(channelId: string) {
    const list = channelMsgs.get(channelId);
    if (!list) return;
    for (const id of list) {
        const s = states.get(id);
        if (s && s.st < ST_READ) s.st = ST_READ;
    }
}

function upgradeMessage(channelId: string, messageId: string, minSt: number) {
    const s = states.get(messageId);
    if (s) {
        if (s.st < minSt) s.st = minSt;
        return;
    }
    // رسالة ما سُجّلت (مثلاً من جلسة سابقة) — سجّلها بالدليل الكافي
    remember(channelId, messageId, minSt);
}

// ── أيقونة الصح ──
function TickIcon({ state }: { state: number; }) {
    const blue = state === ST_READ;
    const color = blue ? "#53bdeb" : "currentColor";
    return (
        <svg
            width="17"
            height="12"
            viewBox="0 0 18 12"
            fill="none"
            aria-hidden="true"
            style={{ flexShrink: 0, opacity: 0.85, marginInlineStart: 4, verticalAlign: "-1px" }}
        >
            {state >= ST_DELIVERED && (
                <path
                    d="M1 6.4l2.7 2.7L8.6 3.2"
                    stroke={color}
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                />
            )}
            <path
                d={state >= ST_DELIVERED ? "M7.2 6.4l2.7 2.7L14.8 3.2" : "M1 6.4l2.7 2.7L8.6 3.2"}
                stroke={color}
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function stateFor(message: any, channelId: string): number | null {
    const id = message?.id;
    if (!id) return null;
    const known = states.get(id)?.st;
    if (known) return known;

    // fallback: رسالتي الحديثة في DM بدون حالة مسجّلة (مثلاً id متفائل تغيّر)
    const me = myId();
    if (message?.author?.id !== me) return null;
    const ts = Date.parse(message?.timestamp ?? "");
    if (!Number.isFinite(ts) || Date.now() - ts > FALLBACK_WINDOW_MS) return null;

    const st = anyPartnerOnline(channelId) ? ST_DELIVERED : ST_SENT;
    remember(channelId, id, st);
    return st;
}

function ReadReceiptDecoration({ message, channel }: any) {
    const channelId = channel?.id ?? message?.channel_id;
    if (!channelId || !isTrackedChannel(channelId)) return null;
    if (message?.author?.id !== myId()) return null;

    const st = stateFor(message, channelId);
    if (!st) return null;
    return <TickIcon state={st} />;
}

export default definePlugin({
    name: "ReadReceipts",
    isFan: true,
    description: t("إيصالات قراءة بنمط واتساب للرسائل الخاصة: صح رمادي = مُرسل، صحين رمادي = وصل، صحين أزرق = اتشاف", "WhatsApp-style read receipts for DMs: 1 gray = sent, 2 gray = delivered, 2 blue = seen"),
    authors: [Devs.FAN],
    tags: ["Chat"],
    dependencies: ["MessageDecorationsAPI"],
    settings,

    renderMessageDecoration(props: any) {
        return <ReadReceiptDecoration {...props} />;
    },

    flux: {
        MESSAGE_CREATE({ channelId, message }: any) {
            if (!channelId || !message?.id || !isTrackedChannel(channelId)) return;
            const me = myId();
            if (!me) return;

            if (message.author?.id === me) {
                remember(channelId, message.id, anyPartnerOnline(channelId) ? ST_DELIVERED : ST_SENT);
            } else {
                const partners = partnerIds(channelId);
                if (partners.includes(message.author?.id)) {
                    // ردّ من الطرف الثاني = شاف المحادثة
                    markChannelRead(channelId);
                }
            }
        },

        // إقرار وصول الرسالة من ديسكورد (MESSAGE_ACK) — على الأقل "وصلت"
        MESSAGE_ACK(action: any) {
            const channelId = action?.channelId ?? action?.channel_id;
            const messageId = action?.messageId ?? action?.message_id;
            if (!channelId || !messageId || !isTrackedChannel(channelId)) return;
            upgradeMessage(channelId, messageId, ST_DELIVERED);
        },

        // الطرف الثاني يكتب = فاتح الشات قدامك → "شافها"
        TYPING_START(action: any) {
            const channelId = action?.channelId ?? action?.channel_id;
            if (!channelId || !isTrackedChannel(channelId)) return;
            const uid = action?.userId ?? action?.user?.id ?? action?.user_id;
            if (!uid) return;
            if (!partnerIds(channelId).includes(uid)) return;
            markChannelRead(channelId);
        },

        // تغيّرت حالة الاتصال → رقِّ "مرسلة" إلى "وصلت" إن صار أونلاين
        PRESENCE_UPDATES() {
            for (const [channelId, list] of channelMsgs) {
                if (!anyPartnerOnline(channelId)) continue;
                for (const id of list) {
                    const s = states.get(id);
                    if (s && s.st === ST_SENT) s.st = ST_DELIVERED;
                }
            }
        }
    },

    stop() {
        states.clear();
        channelMsgs.clear();
    }
});
