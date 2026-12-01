/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { UserAreaButton, UserAreaRenderProps } from "@api/UserArea";
import { Devs } from "@utils/constants";
import definePlugin from "@utils/types";
import { React, SelectedChannelStore, useEffect, useState } from "@webpack/common";

import { RecorderEngine } from "./recorderEngine";
import { settings } from "./settings";
import { RecorderIcon } from "./ui/RecorderIcon";
import { openRecorderModal } from "./ui/RecorderModal";

let autoRecordTimer: any = null;

function handleVoiceChannelChange(channelId?: string | null) {
    if (autoRecordTimer) {
        clearTimeout(autoRecordTimer);
        autoRecordTimer = null;
    }

    if (!channelId) {
        // Disconnected from voice channel
        if (RecorderEngine.isRecording()) {
            void RecorderEngine.stop();
        }
        return;
    }

    if (!settings.store.autoRecord) return;

    // Give Discord 800ms to establish RTC connection and populate voice stores
    autoRecordTimer = setTimeout(async () => {
        autoRecordTimer = null;
        const currentVoiceId = SelectedChannelStore.getVoiceChannelId();
        if (currentVoiceId && (currentVoiceId === channelId || !channelId)) {
            const targetId = currentVoiceId;
            if (RecorderEngine.isRecording()) {
                if (RecorderEngine.getActiveChannelId() !== targetId) {
                    await RecorderEngine.stop();
                    if (SelectedChannelStore.getVoiceChannelId() === targetId) {
                        await RecorderEngine.start(targetId);
                    }
                }
            } else {
                await RecorderEngine.start(targetId);
            }
        }
    }, 800);
}

function VoiceRecorderUserAreaButton({ iconForeground, hideTooltips, nameplate }: UserAreaRenderProps) {
    const [isRecording, setIsRecording] = useState(() => RecorderEngine.isRecording());

    useEffect(() => {
        return RecorderEngine.subscribe(() => {
            setIsRecording(RecorderEngine.isRecording());
        });
    }, []);

    return (
        <UserAreaButton
            onClick={openRecorderModal}
            role="button"
            tooltipText={hideTooltips ? void 0 : isRecording ? "مسجل الروم الصوتي (جاري التسجيل...)" : "مسجل الروم الصوتي"}
            icon={<RecorderIcon className={iconForeground} isRecording={isRecording} />}
            plated={nameplate != null}
            redGlow={isRecording}
        />
    );
}

export default definePlugin({
    name: "VoiceRoomRecorder",
    description: "Records voice channel video and audio in high quality showing members, usernames, avatars, and speaking status, with auto start/stop and saving in Videos/FanCord",
    authors: [Devs.FAN],
    isFan: true,
    dependencies: ["UserAreaAPI"],
    settings,

    userAreaButton: {
        icon: RecorderIcon,
        render: VoiceRecorderUserAreaButton
    },

    beforeUnloadHandler: null as (() => void) | null,

    start() {
        this.beforeUnloadHandler = () => {
            if (autoRecordTimer) {
                clearTimeout(autoRecordTimer);
                autoRecordTimer = null;
            }
            if (RecorderEngine.isRecording()) {
                void RecorderEngine.stop();
            }
        };
        window.addEventListener("beforeunload", this.beforeUnloadHandler);
    },

    stop() {
        if (this.beforeUnloadHandler) {
            window.removeEventListener("beforeunload", this.beforeUnloadHandler);
            this.beforeUnloadHandler = null;
        }
        if (autoRecordTimer) {
            clearTimeout(autoRecordTimer);
            autoRecordTimer = null;
        }
        if (RecorderEngine.isRecording()) {
            void RecorderEngine.stop();
        }
    },

    flux: {
        VOICE_CHANNEL_SELECT({ channelId }: { channelId?: string | null }) {
            handleVoiceChannelChange(channelId);
        },

        SPEAKING({ userId, speakingFlags }: { userId: string; speakingFlags: number }) {
            RecorderEngine.onSpeaking(userId, speakingFlags > 0);
        },

        VOICE_STATE_UPDATES() {
            RecorderEngine.onVoiceStateUpdate();
        }
    }
});
