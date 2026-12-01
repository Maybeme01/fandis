/*
 * FanCord — GameFocus (وضع اللعب)
 * Keeps only the voice room + its chat on screen and stops UI motion.
 */

import { definePluginSettings, SettingsStore, useSettings } from "@api/Settings";
import { t } from "@utils/esharqI18n";
import definePlugin, { OptionType } from "@utils/types";
import { Devs } from "@utils/constants";
import { addHeaderBarButton, HeaderBarButton, removeHeaderBarButton } from "@api/HeaderBar";
import { React } from "@webpack/common";

import managedStyle from "./style.css?managed";

const BODY_ON = "fc-gf-on";
const BODY_LISTS = "fc-gf-lists";
const BODY_CALM = "fc-gf-calm";

const SETTINGS_PATH = "plugins.GameFocus";

export const settings = definePluginSettings({
    // ⚠️ لا تسمِّه "enabled" — هذا الاسم محجوز لعلم تفعيل الإضافة نفسها
    // (plugins.GameFocus.enabled)، فتضارب الأسماء كان يفعّل الوضع دائماً.
    active: {
        type: OptionType.BOOLEAN,
        description: t("تفعيل وضع اللعب من شريط الأدوات", "Enable Game Focus from the toolbar"),
        default: false
    },
    hideLists: {
        type: OptionType.BOOLEAN,
        description: t("إخفاء قوائم السيرفرات والقنوات والأعضاء والطبقات المنبثقة", "Hide server, channel, member lists and popouts"),
        default: true
    },
    killMotion: {
        type: OptionType.BOOLEAN,
        description: t("إيقاف كل الحركات والانتقالات في الواجهة", "Stop all UI animations and transitions"),
        default: true
    },
    stopMedia: {
        type: OptionType.BOOLEAN,
        description: t("إيقاف تشغيل مقاطع الصوت والفيديو (GIF)", "Pause audio/video playback (GIFs)"),
        default: true
    }
});

let mediaTimer: ReturnType<typeof setInterval> | null = null;

function pauseMedia() {
    const media = document.querySelectorAll<HTMLMediaElement>("video, audio");
    for (const el of media) {
        if (!el.paused) el.pause();
    }
}

function syncMediaTimer() {
    const want = settings.store.active && settings.store.stopMedia;
    if (want && !mediaTimer) {
        pauseMedia();
        mediaTimer = setInterval(pauseMedia, 2500);
    } else if (!want && mediaTimer) {
        clearInterval(mediaTimer);
        mediaTimer = null;
    }
}

function apply() {
    const { active, hideLists, killMotion } = settings.store;
    const body = document.body;
    if (!body) return;

    body.classList.toggle(BODY_ON, !!active);
    body.classList.toggle(BODY_LISTS, !!(active && hideLists));
    body.classList.toggle(BODY_CALM, !!(active && killMotion));

    syncMediaTimer();
}

function onSettingsChange() {
    apply();
}

function GamepadIcon() {
    return (
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
            <path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.59C2.6 9.42 2 14.46 2 16a3 3 0 0 0 3 3c1.1 0 1.95-.7 2.82-1.41.38-.31.84-.59 1.35-.75l1.48-.48a2 2 0 0 1 1.3 0l1.48.48c.51.16.97.44 1.35.75C16.05 18.3 16.9 19 18 19a3 3 0 0 0 3-3c0-1.54-.6-6.58-.68-7.41A4 4 0 0 0 17.32 5zM7.5 13a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm9 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z" />
        </svg>
    );
}

function FocusButton() {
    const store = useSettings(["plugins.GameFocus.active"]);
    const enabled = !!store.plugins?.GameFocus?.active;

    return (
        <HeaderBarButton
            icon={GamepadIcon}
            tooltip={enabled
                ? t("وضع اللعب مفعّل — انقر للخروج", "Game Focus is on — click to exit")
                : t("وضع اللعب — إظهار الروم والشات فقط", "Game Focus — show only the room and its chat")}
            selected={enabled}
            onClick={() => { settings.store.active = !settings.store.active; }}
        />
    );
}

export default definePlugin({
    name: "GameFocus",
    isFan: true,
    description: t("وضع اللعب: يركّز الواجهة على الروم الصوتي وشاته، ويخفي باقي القوائم، ويوقف الحركات", "Game Focus: keeps only the voice room and its chat, hides the rest, stops motion"),
    authors: [Devs.FAN],
    tags: ["Voice", "Utility"],
    dependencies: ["HeaderBarAPI"],
    settings,
    managedStyle,

    start() {
        SettingsStore.addChangeListener(SETTINGS_PATH, onSettingsChange);
        addHeaderBarButton("fancord-game-focus", () => <FocusButton />, 6);
        apply();
    },

    stop() {
        SettingsStore.removeChangeListener(SETTINGS_PATH, onSettingsChange);
        removeHeaderBarButton("fancord-game-focus");

        document.body?.classList.remove(BODY_ON, BODY_LISTS, BODY_CALM);
        if (mediaTimer) {
            clearInterval(mediaTimer);
            mediaTimer = null;
        }
    }
});
