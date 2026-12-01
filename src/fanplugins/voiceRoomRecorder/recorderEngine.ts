/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showNotification } from "@api/Notifications";
import { findByCodeLazy, findStoreLazy } from "@webpack";
import { ChannelStore, GuildMemberStore, GuildStore, MediaEngineStore, SelectedChannelStore, showToast, UserStore, VoiceStateStore } from "@webpack/common";

import { drawRoomToCanvas, type ParticipantInfo, type RoomRenderData } from "./canvasRenderer";
import { settings } from "./settings";

interface NativeType {
    getVideosPath: () => Promise<string>;
    getDesktopSourceId?: () => Promise<string>;
    saveRecording: (fileName: string, buffer: Uint8Array) => Promise<{ success: boolean; filePath: string }>;
    openFolder: (targetPath?: string) => Promise<boolean>;
    getLoopbackDevices?: () => Promise<{ name: string; id: string }[]>;
    startLoopbackCapture?: (targetDevice?: string) => Promise<{ success: boolean; port: number; sampleRate: number; deviceName: string }>;
    stopLoopbackCapture?: () => Promise<boolean>;
    fetchAvatarBase64?: (url: string) => Promise<string | null>;
}

const getNative = (): NativeType | undefined => {
    return (VencordNative?.pluginHelpers as any)?.VoiceRoomRecorder;
};

const SpeakingStore = findStoreLazy("SpeakingStore");
const getDesktopSources = findByCodeLazy("desktop sources");

// AudioWorklet processor: runs on the audio rendering thread, so Discord
// main-thread jank (React renders, canvas draws, MediaRecorder) cannot starve
// it — the old ScriptProcessorNode ran on the main thread and chopped audio.
const LOOPBACK_WORKLET_SOURCE = `
class FanCordLoopbackProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.deviceRate = 48000;
        this.ctxRate = sampleRate;
        this.ringFrames = Math.max(96000, this.deviceRate * 4);
        this.ringL = new Float32Array(this.ringFrames);
        this.ringR = new Float32Array(this.ringFrames);
        this.writeHead = 0;
        this.readPos = 0;
        this.available = 0;
        this.isPlaying = false;
        this.targetFrames = Math.floor(this.deviceRate * 0.20);
        this.maxFrames = Math.floor(this.deviceRate * 0.60);

        this.port.onmessage = e => {
            const msg = e.data;
            if (msg && msg.type === "config") {
                const newRate = msg.deviceSampleRate || 48000;
                if (newRate !== this.deviceRate) {
                    this.deviceRate = newRate;
                    this.ringFrames = Math.max(96000, this.deviceRate * 4);
                    this.ringL = new Float32Array(this.ringFrames);
                    this.ringR = new Float32Array(this.ringFrames);
                    this.writeHead = 0;
                    this.readPos = 0;
                    this.available = 0;
                    this.isPlaying = false;
                }
                this.targetFrames = Math.floor(this.deviceRate * 0.20);
                this.maxFrames = Math.floor(this.deviceRate * 0.60);
                return;
            }
            const floats = msg;
            if (!floats || !floats.length) return;
            const frameCount = floats.length >> 1;
            for (let f = 0; f < frameCount; f++) {
                let l = floats[f * 2];
                let r = floats[f * 2 + 1];
                if (!Number.isFinite(l)) l = 0;
                else if (l > 1.0) l = 1.0;
                else if (l < -1.0) l = -1.0;
                if (!Number.isFinite(r)) r = 0;
                else if (r > 1.0) r = 1.0;
                else if (r < -1.0) r = -1.0;

                this.ringL[this.writeHead] = l;
                this.ringR[this.writeHead] = r;
                this.writeHead = (this.writeHead + 1) % this.ringFrames;

                if (this.available < this.ringFrames) {
                    this.available++;
                } else {
                    this.readPos = (this.readPos + 1) % this.ringFrames;
                }
            }
        };
    }

    process(inputs, outputs) {
        const out = outputs[0];
        if (!out || !out.length) return true;
        const outL = out[0];
        const outR = out.length > 1 ? out[1] : out[0];
        const neededOut = outL.length;
        const ratio = this.deviceRate / this.ctxRate;

        // Initial pre-roll buffering
        if (!this.isPlaying) {
            if (this.available >= this.targetFrames) {
                this.isPlaying = true;
                this.readPos = (this.writeHead - this.available + this.ringFrames) % this.ringFrames;
            } else {
                outL.fill(0);
                if (outR !== outL) outR.fill(0);
                return true;
            }
        }

        // Overrun protection (drop excess down to target)
        if (this.available > this.maxFrames) {
            const drop = this.available - this.targetFrames;
            this.readPos = (this.readPos + drop) % this.ringFrames;
            this.available = this.targetFrames;
        }

        // Clock drift control (adjust read speed ±2%)
        const diff = this.available - this.targetFrames;
        const speedFactor = 1.0 + Math.max(-0.02, Math.min(0.02, (diff / this.targetFrames) * 0.05));
        const speed = ratio * speedFactor;
        const neededFrames = neededOut * speed;

        // Underrun: output what we have with a fade, zeros for the rest,
        // and keep playing — resumes instantly when data arrives (no re-buffer gap)
        if (this.available < neededFrames) {
            const canRead = Math.max(0, Math.min(neededOut, Math.floor(this.available / speed)));
            for (let i = 0; i < canRead; i++) {
                const pos = this.readPos;
                const idx0 = Math.floor(pos) % this.ringFrames;
                const idx1 = (idx0 + 1) % this.ringFrames;
                const frac = pos - Math.floor(pos);
                const fade = canRead > 0 ? 1.0 - (i / canRead) : 0;

                outL[i] = (this.ringL[idx0] * (1 - frac) + this.ringL[idx1] * frac) * fade;
                if (outR !== outL) {
                    outR[i] = (this.ringR[idx0] * (1 - frac) + this.ringR[idx1] * frac) * fade;
                }

                this.readPos = (this.readPos + speed) % this.ringFrames;
            }
            for (let i = canRead; i < neededOut; i++) {
                outL[i] = 0;
                if (outR !== outL) outR[i] = 0;
            }
            this.available = Math.max(0, this.available - neededFrames);
            return true;
        }

        // Continuous unbroken playback
        for (let i = 0; i < neededOut; i++) {
            const pos = this.readPos;
            const idx0 = Math.floor(pos) % this.ringFrames;
            const idx1 = (idx0 + 1) % this.ringFrames;
            const frac = pos - Math.floor(pos);

            outL[i] = this.ringL[idx0] * (1 - frac) + this.ringL[idx1] * frac;
            if (outR !== outL) {
                outR[i] = this.ringR[idx0] * (1 - frac) + this.ringR[idx1] * frac;
            }

            this.readPos = (this.readPos + speed) % this.ringFrames;
        }

        this.available -= neededFrames;
        if (this.available < 0) this.available = 0;
        return true;
    }
}
registerProcessor("fancord-loopback", FanCordLoopbackProcessor);
`;

class VoiceRecorderEngine {
    private recording = false;
    private paused = false;
    private startTime = 0;
    private pausedElapsed = 0;
    private pauseTimestamp = 0;
    private activeChannelId: string | null = null;
    private channelName = "";
    private guildName = "";

    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    private canvasStream: MediaStream | null = null;
    private renderIntervalId: any = null;
    private stopPromise: Promise<void> | null = null;

    private audioCtx: AudioContext | null = null;
    private audioDest: MediaStreamAudioDestinationNode | null = null;
    private micStream: MediaStream | null = null;
    private systemStreams: MediaStream[] = [];
    private loopbackAbortController: AbortController | null = null;
    private loopbackScriptNode: ScriptProcessorNode | null = null;
    private loopbackWorkletNode: AudioWorkletNode | null = null;
    private silenceSource: ConstantSourceNode | null = null;

    private mediaRecorder: MediaRecorder | null = null;
    private recordedChunks: BlobPart[] = [];

    private speakingUsers = new Set<string>();
    private listeners = new Set<() => void>();

    public isRecording(): boolean {
        return this.recording;
    }

    public isPaused(): boolean {
        return this.paused;
    }

    public static async getAudioInputDevices(): Promise<{ deviceId: string; label: string }[]> {
        try {
            const discordInputs = (MediaEngineStore as any)?.getInputDevices?.() || {};
            const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
            const list: { deviceId: string; label: string }[] = [];
            const seen = new Set<string>();

            for (const d of devices) {
                if (d.kind === "audioinput") {
                    const label = d.label || discordInputs[d.deviceId]?.name || `مايكروفون ${list.length + 1}`;
                    list.push({ deviceId: d.deviceId, label });
                    seen.add(d.deviceId);
                }
            }

            for (const [id, dev] of Object.entries(discordInputs as Record<string, any>)) {
                if (id && id !== "default" && !seen.has(id)) {
                    list.push({ deviceId: id, label: dev.name || id });
                    seen.add(id);
                }
            }

            return list;
        } catch {
            return [];
        }
    }

    public static async getAudioOutputDevices(): Promise<{ deviceId: string; label: string }[]> {
        const list: { deviceId: string; label: string }[] = [];
        const seen = new Set<string>();

        // 1. Prefer native WASAPI playback devices
        try {
            const native = getNative();
            if (native?.getLoopbackDevices) {
                const devs = await native.getLoopbackDevices();
                if (devs && devs.length > 0) {
                    for (const d of devs) {
                        if (!seen.has(d.id)) {
                            list.push({ deviceId: d.id, label: d.name });
                            seen.add(d.id);
                        }
                    }
                    return list;
                }
            }
        } catch {
            // fallback
        }

        // 2. Fallback to Discord MediaEngine output devices
        try {
            const discordOutputs = (MediaEngineStore as any)?.getOutputDevices?.() || {};
            const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);

            for (const [id, dev] of Object.entries(discordOutputs as Record<string, any>)) {
                const name = dev.name || id;
                if (id && id !== "default" && !seen.has(id)) {
                    list.push({ deviceId: id, label: name });
                    seen.add(id);
                }
            }

            for (const d of devices) {
                if (d.kind === "audiooutput" && !seen.has(d.deviceId)) {
                    const label = d.label || `سماعة ${list.length + 1}`;
                    list.push({ deviceId: d.deviceId, label });
                    seen.add(d.deviceId);
                }
            }

            return list;
        } catch {
            return [];
        }
    }

    public static getActiveDiscordDevices(): { inputName: string; outputName: string } {
        try {
            const inputId = (MediaEngineStore as any)?.getInputDeviceId?.() || "default";
            const outputId = (MediaEngineStore as any)?.getOutputDeviceId?.() || "default";
            const inputDevs = (MediaEngineStore as any)?.getInputDevices?.() || {};
            const outputDevs = (MediaEngineStore as any)?.getOutputDevices?.() || {};

            const inputName = inputDevs[inputId]?.name || (inputId === "default" ? "مايكروفون ديسكورد التلقائي" : inputId);
            const outputName = outputDevs[outputId]?.name || (outputId === "default" ? "سماعة ديسكورد التلقائية" : outputId);

            return { inputName, outputName };
        } catch {
            return { inputName: "تلقائي", outputName: "تلقائي" };
        }
    }

    public async getAudioInputDevices(): Promise<{ deviceId: string; label: string }[]> {
        return VoiceRecorderEngine.getAudioInputDevices();
    }

    public async getAudioOutputDevices(): Promise<{ deviceId: string; label: string }[]> {
        return VoiceRecorderEngine.getAudioOutputDevices();
    }

    public getActiveDiscordDevices(): { inputName: string; outputName: string } {
        return VoiceRecorderEngine.getActiveDiscordDevices();
    }

    public getActiveChannelId(): string | null {
        return this.activeChannelId;
    }

    public getDuration(): number {
        if (!this.recording) return 0;
        if (this.paused) return Math.floor(this.pausedElapsed);
        return Math.floor(this.pausedElapsed + ((Date.now() - this.startTime) / 1000));
    }

    public getCurrentRoomInfo(): { channelName: string; guildName: string; count: number } {
        return {
            channelName: this.channelName || "Voice Room",
            guildName: this.guildName || "Direct / Server",
            count: this.getParticipants().length
        };
    }

    public subscribe(fn: () => void): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    private emitChange() {
        for (const fn of this.listeners) {
            try {
                fn();
            } catch {
                // ignore
            }
        }
    }

    public onSpeaking(userId: string, isSpeaking: boolean) {
        if (isSpeaking) {
            this.speakingUsers.add(userId);
        } else {
            this.speakingUsers.delete(userId);
        }
    }

    public onVoiceStateUpdate() {
        this.emitChange();
    }

    public async openFolder(): Promise<boolean> {
        const native = getNative();
        if (native?.openFolder) {
            return await native.openFolder();
        }
        return false;
    }

    private resolveChannelMetadata(channelId: string) {
        try {
            const channel = ChannelStore.getChannel(channelId);
            if (channel) {
                this.channelName = channel.name || "Voice Room";
                const guild = channel.guild_id ? GuildStore.getGuild(channel.guild_id) : null;
                this.guildName = guild?.name || "Direct Message";
                return;
            }
        } catch {
            // fallback
        }
        this.channelName = "Voice Room";
        this.guildName = "Discord Voice";
    }

    private getParticipants(): ParticipantInfo[] {
        if (!this.activeChannelId) return [];

        try {
            const voiceStates = VoiceStateStore.getVoiceStatesForChannel(this.activeChannelId);
            if (!voiceStates) return [];

            const channel = ChannelStore.getChannel(this.activeChannelId);
            const guildId = channel?.guild_id;

            return Object.values(voiceStates).map((state: any) => {
                const user = UserStore.getUser(state.userId);
                const nick = guildId ? GuildMemberStore.getNick(guildId, state.userId) : null;
                const displayName = nick || user?.globalName || user?.username || `User ${state.userId.slice(-4)}`;
                const username = user?.username ? `@${user.username}` : `@${state.userId}`;
                const avatarUrl = user?.getAvatarURL ? user.getAvatarURL(guildId, 128, false) : "";
                const isSpeaking = Boolean(SpeakingStore?.isSpeaking?.(state.userId) || this.speakingUsers.has(state.userId));

                return {
                    id: state.userId,
                    username,
                    globalName: displayName,
                    avatarUrl,
                    isSpeaking,
                    isMuted: Boolean(state.mute || state.selfMute),
                    isDeafened: Boolean(state.deaf || state.selfDeaf),
                    isStreaming: Boolean(state.selfStream),
                    isCameraOn: Boolean(state.selfVideo)
                };
            });
        } catch {
            return [];
        }
    }

    public async start(channelId?: string): Promise<boolean> {
        if (this.recording) return true;
        if (this.stopPromise) {
            await this.stopPromise;
        }

        const targetChannelId = channelId || SelectedChannelStore.getVoiceChannelId();
        if (!targetChannelId) {
            showToast({ text: "يجب أن تكون داخل روم صوتي لبدء التسجيل", variant: "critical" });
            return false;
        }

        this.activeChannelId = targetChannelId;
        this.resolveChannelMetadata(targetChannelId);
        this.startTime = Date.now();
        this.pausedElapsed = 0;
        this.paused = false;
        this.recordedChunks = [];

        // 1. Setup Canvas (1280x720 30FPS) - Fresh canvas per recording session
        this.canvas = document.createElement("canvas");
        this.canvas.width = 1280;
        this.canvas.height = 720;
        this.ctx = this.canvas.getContext("2d");

        // Draw initial frame immediately
        if (this.ctx) {
            const initialData: RoomRenderData = {
                channelName: this.channelName,
                guildName: this.guildName,
                durationSeconds: 0,
                participants: this.getParticipants()
            };
            drawRoomToCanvas(this.ctx, this.canvas.width, this.canvas.height, initialData);
        }

        // 2. Setup Audio Engine & Mixing
        const mixedAudioTracks: MediaStreamTrack[] = [];
        try {
            const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
            if (!this.audioCtx || this.audioCtx.state === "closed") {
                this.audioCtx = new AudioContextClass();
            }

            if (this.audioCtx.state === "suspended") {
                await this.audioCtx.resume().catch(() => {});
            }

            // User interaction listener to resume AudioContext if suspended
            const ensureAudioRunning = () => {
                if (this.audioCtx && this.audioCtx.state === "suspended") {
                    void this.audioCtx.resume();
                }
            };
            window.addEventListener("click", ensureAudioRunning, { once: true, passive: true });
            window.addEventListener("keydown", ensureAudioRunning, { once: true, passive: true });

            this.audioDest = this.audioCtx.createMediaStreamDestination();
            const dest = this.audioDest;

            // Continuous silent source keeping Web Audio clock active even in background
            try {
                this.silenceSource = this.audioCtx.createConstantSource();
                this.silenceSource.offset.value = 0;
                this.silenceSource.connect(dest);
                this.silenceSource.start();
            } catch {}

            // A. Capture Microphone (Smart Sync with Discord)
            if (settings.store.recordMic) {
                try {
                    const discordInputs = (MediaEngineStore as any)?.getInputDevices?.() || {};
                    const discordInputId = (MediaEngineStore as any)?.getInputDeviceId?.() || "default";
                    const discordInputName = discordInputs[discordInputId]?.name || "";
                    const chosenMic = settings.store.micAudioDeviceId;

                    let targetDeviceId: string | undefined;

                    try {
                        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
                        const audioInputs = devices.filter(d => d.kind === "audioinput");

                        if (chosenMic && chosenMic !== "auto" && chosenMic !== "default") {
                            const exact = audioInputs.find(d => d.deviceId === chosenMic || d.label === chosenMic);
                            if (exact) targetDeviceId = exact.deviceId;
                        } else if (discordInputId !== "default" && discordInputName) {
                            const matched = audioInputs.find(d =>
                                d.deviceId === discordInputId ||
                                (d.label && (
                                    d.label.toLowerCase().includes(discordInputName.toLowerCase()) ||
                                    discordInputName.toLowerCase().includes(d.label.toLowerCase())
                                ))
                            );
                            if (matched) targetDeviceId = matched.deviceId;
                        }
                    } catch {}

                    this.micStream = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            echoCancellation: false,
                            noiseSuppression: false,
                            autoGainControl: false,
                            ...(targetDeviceId ? { deviceId: { exact: targetDeviceId } } : {})
                        }
                    }).catch(async () => {
                        return navigator.mediaDevices.getUserMedia({ audio: true });
                    });

                    if (this.micStream && this.audioCtx) {
                        const micSource = this.audioCtx.createMediaStreamSource(this.micStream);
                        const micGain = this.audioCtx.createGain();
                        micGain.gain.value = 1.0;
                        micSource.connect(micGain);
                        micGain.connect(dest);
                    }
                } catch (err) {
                    console.warn("[VoiceRoomRecorder] Microphone capture failed:", err);
                }
            }

            // B. Capture Room Participants Audio via Windows WASAPI Loopback (Voicemeeter / SteelSeries / Default)
            if (settings.store.recordSystemAudio) {
                const native = getNative();
                const chosenRoomDevice = settings.store.roomAudioDeviceId;
                const outputDevices = (MediaEngineStore as any)?.getOutputDevices?.() || {};
                const activeOutputId = (MediaEngineStore as any)?.getOutputDeviceId?.() || "default";
                const activeOutputName = outputDevices[activeOutputId]?.name || "";

                const inputDevices = (MediaEngineStore as any)?.getInputDevices?.() || {};
                const activeInputId = (MediaEngineStore as any)?.getInputDeviceId?.() || "default";
                const activeInputName = inputDevices[activeInputId]?.name || "";

                let targetDeviceArg = "";
                let nativeDevs: { name: string; id: string }[] = [];
                if (native?.getLoopbackDevices) {
                    try {
                        nativeDevs = await native.getLoopbackDevices();
                    } catch {}
                }

                // If user selected auto, OR if user mistakenly selected mic device as room device:
                if (!chosenRoomDevice || chosenRoomDevice === "auto" || (activeInputName && chosenRoomDevice === activeInputName)) {
                    if (activeOutputId !== "default" && activeOutputName) {
                        // User has a specific output in Discord (e.g. SteelSeries Sonar - Chat, VoiceMeeter Aux Input)
                        const matched = nativeDevs.find(d =>
                            d.id === activeOutputId ||
                            d.name.toLowerCase() === activeOutputName.toLowerCase() ||
                            d.name.toLowerCase().includes(activeOutputName.toLowerCase()) ||
                            activeOutputName.toLowerCase().includes(d.name.toLowerCase())
                        );
                        targetDeviceArg = matched ? matched.id : (activeOutputName || activeOutputId);
                    } else {
                        // Discord output set to "Default". On Windows, capture default playback device!
                        targetDeviceArg = "";
                    }
                } else if (chosenRoomDevice === "default" || chosenRoomDevice === "loopback") {
                    targetDeviceArg = "";
                } else if (chosenRoomDevice === "communications") {
                    targetDeviceArg = "communications";
                } else {
                    const matched = nativeDevs.find(d =>
                        d.id === chosenRoomDevice ||
                        d.name === chosenRoomDevice ||
                        d.name.toLowerCase().includes(chosenRoomDevice.toLowerCase()) ||
                        chosenRoomDevice.toLowerCase().includes(d.name.toLowerCase())
                    );
                    targetDeviceArg = matched ? matched.id : chosenRoomDevice;
                }

                let loopbackActive = false;
                if (native?.startLoopbackCapture) {
                    try {
                        const res = await native.startLoopbackCapture(targetDeviceArg);
                        if (res?.success && res.port && this.audioCtx) {
                            loopbackActive = true;
                            this.startLoopbackAudioPipeline(res.port, res.sampleRate || 48000, dest);
                        }
                    } catch (err) {
                        console.warn("[VoiceRoomRecorder] Native loopback start failed:", err);
                    }
                }

                // Fallback to desktop screen audio if native loopback failed
                if (!loopbackActive) {
                    await this.setupDesktopFallbackAudio(dest);
                }
            }

            mixedAudioTracks.push(...dest.stream.getAudioTracks());
        } catch (err) {
            console.error("[VoiceRoomRecorder] Audio initialization error:", err);
        }

        // 3. Setup Video & Combined MediaStream
        this.canvasStream = this.canvas.captureStream(30);
        const combinedTracks: MediaStreamTrack[] = [
            ...this.canvasStream.getVideoTracks(),
            ...mixedAudioTracks
        ];
        const combinedStream = new MediaStream(combinedTracks);

        // 4. Setup MediaRecorder with Supported MimeType
        const mimeTypes = [
            "video/webm;codecs=vp9,opus",
            "video/webm;codecs=vp8,opus",
            "video/webm;codecs=h264,opus",
            "video/webm",
            "video/mp4"
        ];
        let supportedMime = "";
        for (const m of mimeTypes) {
            if (MediaRecorder.isTypeSupported(m)) {
                supportedMime = m;
                break;
            }
        }

        try {
            this.mediaRecorder = new MediaRecorder(
                combinedStream,
                supportedMime ? { mimeType: supportedMime, videoBitsPerSecond: 2_500_000 } : undefined
            );
        } catch {
            this.mediaRecorder = new MediaRecorder(combinedStream);
        }

        this.mediaRecorder.ondataavailable = e => {
            if (e.data && e.data.size > 0) {
                this.recordedChunks.push(e.data);
            }
        };

        this.mediaRecorder.onerror = err => {
            console.error("[VoiceRoomRecorder] MediaRecorder error:", err);
            showToast({ text: "حدث خطأ أثناء تسجيل الفيديو", variant: "critical" });
            void this.stop();
        };

        this.mediaRecorder.start(1000);
        this.recording = true;

        // 5. Start Canvas Render Loop
        this.startRenderLoop();

        this.emitChange();
        showToast({ text: `بدأ تسجيل الروم الصوتي: ${this.channelName}`, variant: "success" });
        return true;
    }

    private startLoopbackAudioPipeline(
        port: number,
        deviceSampleRate: number,
        dest: MediaStreamAudioDestinationNode
    ) {
        if (!this.audioCtx) return;

        // AudioWorklet runs on the audio thread — immune to main-thread jank.
        // Fall back to the legacy ScriptProcessorNode path if unavailable.
        if (this.audioCtx.audioWorklet) {
            void this.startLoopbackWorklet(port, deviceSampleRate, dest).then(ok => {
                if (!ok && this.recording) {
                    this.startLoopbackAudioPipelineLegacy(port, deviceSampleRate, dest);
                }
            });
            return;
        }
        this.startLoopbackAudioPipelineLegacy(port, deviceSampleRate, dest);
    }

    private async startLoopbackWorklet(
        port: number,
        deviceSampleRate: number,
        dest: MediaStreamAudioDestinationNode
    ): Promise<boolean> {
        const ctx = this.audioCtx;
        if (!ctx?.audioWorklet) return false;

        try {
            const blobUrl = URL.createObjectURL(new Blob([LOOPBACK_WORKLET_SOURCE], { type: "text/javascript" }));
            try {
                await ctx.audioWorklet.addModule(blobUrl);
            } finally {
                URL.revokeObjectURL(blobUrl);
            }
        } catch (err) {
            console.warn("[VoiceRoomRecorder] AudioWorklet unavailable, falling back:", err);
            return false;
        }

        let node: AudioWorkletNode;
        try {
            node = new AudioWorkletNode(ctx, "fancord-loopback", {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [2]
            });
        } catch (err) {
            console.warn("[VoiceRoomRecorder] AudioWorkletNode failed, falling back:", err);
            return false;
        }

        this.loopbackWorkletNode = node;
        node.port.postMessage({ type: "config", deviceSampleRate });

        this.loopbackAbortController = new AbortController();
        const { signal } = this.loopbackAbortController;

        // Stream raw stereo Float32 PCM from the helper and hand it to the worklet
        void (async () => {
            try {
                const resp = await fetch(`http://127.0.0.1:${port}/audio`, { signal });
                const reader = resp.body?.getReader();
                if (!reader) return;

                let remainder = new Uint8Array(0);
                while (this.recording && !signal.aborted) {
                    const { value, done } = await reader.read();
                    if (done || !value) break;

                    let chunk = value;
                    if (remainder.length > 0) {
                        const merged = new Uint8Array(remainder.length + value.length);
                        merged.set(remainder, 0);
                        merged.set(value, remainder.length);
                        chunk = merged;
                        remainder = new Uint8Array(0);
                    }

                    const unaligned = chunk.length % 8;
                    if (unaligned > 0) {
                        remainder = chunk.slice(chunk.length - unaligned);
                        chunk = chunk.subarray(0, chunk.length - unaligned);
                    }

                    if (chunk.length >= 8) {
                        const floats = (chunk.byteOffset % 4 === 0)
                            ? new Float32Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 4)
                            : new Float32Array(chunk.slice().buffer, 0, chunk.byteLength / 4);
                        try {
                            node.port.postMessage(floats);
                        } catch {}
                    }
                }
            } catch (err) {
                console.warn("[VoiceRoomRecorder] Loopback stream stopped:", err);
            }
        })();

        const roomGain = ctx.createGain();
        roomGain.gain.value = 1.0;
        node.connect(roomGain);
        roomGain.connect(dest);
        return true;
    }

    private startLoopbackAudioPipelineLegacy(
        port: number,
        deviceSampleRate: number,
        dest: MediaStreamAudioDestinationNode
    ) {
        if (!this.audioCtx) return;

        const ctxSampleRate = this.audioCtx.sampleRate || 48000;
        const resampleRatio = deviceSampleRate / ctxSampleRate;

        // Circular buffer storing 4 seconds of stereo frames at device sample rate
        const RING_FRAMES = Math.max(96000, deviceSampleRate * 4);
        const ringL = new Float32Array(RING_FRAMES);
        const ringR = new Float32Array(RING_FRAMES);
        let writeHead = 0;
        let readPos = 0.0;
        let availableFrames = 0;
        let isPlaying = false;

        this.loopbackAbortController = new AbortController();
        const { signal } = this.loopbackAbortController;

        // Background HTTP Stream reader
        void (async () => {
            try {
                const resp = await fetch(`http://127.0.0.1:${port}/audio`, { signal });
                const reader = resp.body?.getReader();
                if (!reader) return;

                let remainder = new Uint8Array(0);
                while (this.recording && !signal.aborted) {
                    const { value, done } = await reader.read();
                    if (done || !value) break;

                    let chunk = value;
                    if (remainder.length > 0) {
                        const merged = new Uint8Array(remainder.length + value.length);
                        merged.set(remainder, 0);
                        merged.set(value, remainder.length);
                        chunk = merged;
                        remainder = new Uint8Array(0);
                    }

                    // Each stereo frame is 2 Float32 samples = 8 bytes
                    const unaligned = chunk.length % 8;
                    if (unaligned > 0) {
                        remainder = chunk.slice(chunk.length - unaligned);
                        chunk = chunk.subarray(0, chunk.length - unaligned);
                    }

                    if (chunk.length >= 8) {
                        const floats = (chunk.byteOffset % 4 === 0)
                            ? new Float32Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 4)
                            : new Float32Array(chunk.slice().buffer, 0, chunk.byteLength / 4);

                        const frameCount = Math.floor(floats.length / 2);
                        for (let f = 0; f < frameCount; f++) {
                            let l = floats[f * 2];
                            let r = floats[f * 2 + 1];

                            // Soft-clamp / sanitize to eliminate digital clipping buzz
                            if (!Number.isFinite(l)) l = 0;
                            else if (l > 1.0) l = 1.0;
                            else if (l < -1.0) l = -1.0;

                            if (!Number.isFinite(r)) r = 0;
                            else if (r > 1.0) r = 1.0;
                            else if (r < -1.0) r = -1.0;

                            ringL[writeHead] = l;
                            ringR[writeHead] = r;
                            writeHead = (writeHead + 1) % RING_FRAMES;

                            if (availableFrames < RING_FRAMES) {
                                availableFrames++;
                            } else {
                                readPos = (readPos + 1) % RING_FRAMES;
                            }
                        }
                    }
                }
            } catch (err) {
                console.warn("[VoiceRoomRecorder] Loopback stream stopped:", err);
            }
        })();

        // Web Audio ScriptProcessorNode: 2048 samples (~42ms)
        const scriptNode = this.audioCtx.createScriptProcessor(2048, 2, 2);
        this.loopbackScriptNode = scriptNode;

        const TARGET_BUFFER_FRAMES = Math.floor(deviceSampleRate * 0.15); // ~150ms pre-roll
        const MAX_BUFFER_FRAMES = Math.floor(deviceSampleRate * 0.50); // ~500ms max

        scriptNode.onaudioprocess = (e: AudioProcessingEvent) => {
            const outL = e.outputBuffer.getChannelData(0);
            const outR = e.outputBuffer.getChannelData(1);
            const neededOut = outL.length; // 2048 output frames

            // 1. Initial pre-roll buffering
            if (!isPlaying) {
                if (availableFrames >= TARGET_BUFFER_FRAMES) {
                    isPlaying = true;
                    readPos = (writeHead - availableFrames + RING_FRAMES) % RING_FRAMES;
                } else {
                    outL.fill(0);
                    outR.fill(0);
                    return;
                }
            }

            // 2. Overrun protection (drop excess if accumulated > 500ms)
            if (availableFrames > MAX_BUFFER_FRAMES) {
                const drop = availableFrames - TARGET_BUFFER_FRAMES;
                readPos = (readPos + drop) % RING_FRAMES;
                availableFrames = TARGET_BUFFER_FRAMES;
            }

            // 3. Proportional clock drift control (adjust speed ±1.5% to maintain 150ms buffer)
            const diff = availableFrames - TARGET_BUFFER_FRAMES;
            const speedFactor = 1.0 + Math.max(-0.015, Math.min(0.015, (diff / TARGET_BUFFER_FRAMES) * 0.02));
            const speed = resampleRatio * speedFactor;
            const neededFrames = neededOut * speed;

            // 4. Underrun handling with smooth fade-out (prevents chopping / clicking)
            if (availableFrames < neededFrames) {
                const canRead = Math.max(0, Math.min(neededOut, Math.floor(availableFrames / speed)));
                for (let i = 0; i < canRead; i++) {
                    const pos = readPos;
                    const idx0 = Math.floor(pos) % RING_FRAMES;
                    const idx1 = (idx0 + 1) % RING_FRAMES;
                    const frac = pos - Math.floor(pos);
                    const fade = canRead > 0 ? 1.0 - (i / canRead) : 0;

                    outL[i] = (ringL[idx0] * (1 - frac) + ringL[idx1] * frac) * fade;
                    outR[i] = (ringR[idx0] * (1 - frac) + ringR[idx1] * frac) * fade;

                    readPos = (readPos + speed) % RING_FRAMES;
                }
                for (let i = canRead; i < neededOut; i++) {
                    outL[i] = 0;
                    outR[i] = 0;
                }
                availableFrames = 0;
                isPlaying = false; // Gracefully pause and re-buffer
                return;
            }

            // 5. Continuous unbroken playback
            for (let i = 0; i < neededOut; i++) {
                const pos = readPos;
                const idx0 = Math.floor(pos) % RING_FRAMES;
                const idx1 = (idx0 + 1) % RING_FRAMES;
                const frac = pos - Math.floor(pos);

                outL[i] = ringL[idx0] * (1 - frac) + ringL[idx1] * frac;
                outR[i] = ringR[idx0] * (1 - frac) + ringR[idx1] * frac;

                readPos = (readPos + speed) % RING_FRAMES;
            }

            availableFrames -= neededFrames;
            if (availableFrames < 0) availableFrames = 0;
        };

        const roomGain = this.audioCtx.createGain();
        roomGain.gain.value = 1.0;
        scriptNode.connect(roomGain);
        roomGain.connect(dest);
    }

    private async setupDesktopFallbackAudio(dest: MediaStreamAudioDestinationNode) {
        let sourceId = "";
        try {
            const native = getNative();
            if (native?.getDesktopSourceId) {
                sourceId = await native.getDesktopSourceId();
            }
        } catch {}

        if (!sourceId) {
            try {
                const mediaEngine = MediaEngineStore?.getMediaEngine?.();
                if (mediaEngine && getDesktopSources) {
                    const sources = await getDesktopSources(mediaEngine, true, ["screen"], null);
                    if (sources?.[0]?.id) {
                        sourceId = sources[0].id;
                    }
                }
            } catch {}
        }

        if (sourceId) {
            try {
                const sysStream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        mandatory: {
                            chromeMediaSource: "desktop"
                        }
                    },
                    video: {
                        mandatory: {
                            chromeMediaSource: "desktop",
                            chromeMediaSourceId: sourceId
                        }
                    }
                } as any);

                for (const vt of sysStream.getVideoTracks()) {
                    try { vt.stop(); } catch {}
                }

                if (sysStream.getAudioTracks().length > 0 && this.audioCtx) {
                    this.systemStreams.push(sysStream);
                    const sysSource = this.audioCtx.createMediaStreamSource(new MediaStream([sysStream.getAudioTracks()[0]]));
                    const sysGain = this.audioCtx.createGain();
                    sysGain.gain.value = 1.0;
                    sysSource.connect(sysGain);
                    sysGain.connect(dest);
                }
            } catch (err) {
                console.warn("[VoiceRoomRecorder] Desktop fallback audio capture failed:", err);
            }
        }
    }

    private startRenderLoop() {
        const render = () => {
            if (!this.recording) return;

            try {
                if (this.ctx && this.canvas) {
                    const renderData: RoomRenderData = {
                        channelName: this.channelName,
                        guildName: this.guildName,
                        durationSeconds: this.getDuration(),
                        participants: this.getParticipants()
                    };
                    drawRoomToCanvas(this.ctx, this.canvas.width, this.canvas.height, renderData);
                }
            } catch (err) {
                console.error("[VoiceRoomRecorder] Render loop error:", err);
            }
        };

        render();

        if (this.renderIntervalId) clearInterval(this.renderIntervalId);
        this.renderIntervalId = setInterval(() => {
            render();
        }, 33);
    }

    public pause() {
        if (!this.recording || this.paused) return;
        this.paused = true;
        this.pauseTimestamp = Date.now();
        this.pausedElapsed += (Date.now() - this.startTime) / 1000;
        this.mediaRecorder?.pause();
        this.emitChange();
        showToast({ text: "تم إيقاف التسجيل مؤقتاً", variant: "default" });
    }

    public resume() {
        if (!this.recording || !this.paused) return;
        this.paused = false;
        this.startTime = Date.now();
        this.mediaRecorder?.resume();
        this.emitChange();
        showToast({ text: "تم استئناف التسجيل", variant: "default" });
    }

    public async stop(): Promise<void> {
        if (!this.recording) return;
        if (this.stopPromise) return this.stopPromise;

        this.recording = false;
        this.paused = false;

        const duration = this.getDuration();
        const now = new Date();
        const pad = (n: number) => n.toString().padStart(2, "0");
        const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
        const cleanName = (this.channelName || "Room").replace(/[^a-zA-Z0-9_\u0600-\u06FF-]/g, "_");
        const fileName = `FanCord_Voice_${cleanName}_${dateStr}.webm`;

        this.activeChannelId = null;

        if (this.renderIntervalId) {
            clearInterval(this.renderIntervalId);
            this.renderIntervalId = null;
        }

        this.stopPromise = new Promise<void>(resolve => {
            const finishCleanup = async () => {
                // Clean up loopback pipeline
                if (this.loopbackAbortController) {
                    try { this.loopbackAbortController.abort(); } catch {}
                    this.loopbackAbortController = null;
                }
                if (this.loopbackScriptNode) {
                    try { this.loopbackScriptNode.disconnect(); } catch {}
                    this.loopbackScriptNode = null;
                }
                if (this.loopbackWorkletNode) {
                    try {
                        this.loopbackWorkletNode.port.onmessage = null;
                        this.loopbackWorkletNode.port.close();
                        this.loopbackWorkletNode.disconnect();
                    } catch {}
                    this.loopbackWorkletNode = null;
                }

                if (this.silenceSource) {
                    try { this.silenceSource.stop(); } catch {}
                    try { this.silenceSource.disconnect(); } catch {}
                    this.silenceSource = null;
                }

                const native = getNative();
                if (native?.stopLoopbackCapture) {
                    try { void native.stopLoopbackCapture(); } catch {}
                }

                if (this.canvasStream) {
                    for (const track of this.canvasStream.getTracks()) {
                        try { track.stop(); } catch {}
                    }
                    this.canvasStream = null;
                }

                for (const stream of this.systemStreams) {
                    for (const track of stream.getTracks()) {
                        try { track.stop(); } catch {}
                    }
                }
                this.systemStreams = [];

                if (this.micStream) {
                    for (const track of this.micStream.getTracks()) {
                        try { track.stop(); } catch {}
                    }
                    this.micStream = null;
                }

                if (this.audioCtx && this.audioCtx.state !== "closed") {
                    await this.audioCtx.close().catch(() => {});
                    this.audioCtx = null;
                }

                this.audioDest = null;
                this.canvas = null;
                this.ctx = null;
                this.speakingUsers.clear();
                this.mediaRecorder = null;
                this.stopPromise = null;
                this.emitChange();
                resolve();
            };

            if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
                this.mediaRecorder.onstop = async () => {
                    try {
                        await this.handleSaveRecording(fileName, duration);
                    } catch (err) {
                        console.error("[VoiceRoomRecorder] handleSaveRecording error:", err);
                    }
                    await finishCleanup();
                };

                try {
                    this.mediaRecorder.requestData();
                } catch {}
                try {
                    this.mediaRecorder.stop();
                } catch {
                    void finishCleanup();
                }
            } else {
                void finishCleanup();
            }
        });

        return this.stopPromise;
    }

    private async handleSaveRecording(fileName: string, durationSec: number) {
        if (!this.recordedChunks.length) return;

        const totalBytes = this.recordedChunks.reduce(
            (acc, chunk) => acc + (chunk instanceof Blob ? chunk.size : (chunk as any).byteLength || 0),
            0
        );

        // Discard trivial false-starts (less than 25KB or duration under 2 seconds)
        if (totalBytes < 25600 && durationSec < 2) {
            this.recordedChunks = [];
            return;
        }

        const blob = new Blob(this.recordedChunks, { type: "video/webm" });
        const arrayBuffer = await blob.arrayBuffer();
        const buffer = new Uint8Array(arrayBuffer);
        const native = getNative();

        if (native?.saveRecording) {
            const res = await native.saveRecording(fileName, buffer);
            if (res.success) {
                if (settings.store.notifyOnSave) {
                    showToast({ text: `تم حفظ تسجيل الروم بنجاح: ${fileName}`, variant: "success" });
                    showNotification({
                        title: "FanCord Voice Recorder",
                        body: `تم حفظ الفيديو في مجلد Videos/FanCord بنجاح!\n${fileName}`
                    });
                }
            } else {
                showToast({ text: "تعذر حفظ الفيديو في مجلد Videos/FanCord", variant: "critical" });
            }
        } else {
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = fileName;
            a.click();
            URL.revokeObjectURL(url);
            showToast({ text: `تم تنزيل تسجيل الروم: ${fileName}`, variant: "success" });
        }

        this.recordedChunks = [];
    }
}

export const RecorderEngine = new VoiceRecorderEngine();
