/**
 * Chamber Audio Controller
 * Manages crossfading between the tense login piano and warm chamber soundtrack,
 * mute state persistence, and cross-page unlock handoff.
 */
(() => {
    const DEFAULT_TRACKS = {
        login: "/static/audio/LudovicoEinaudi-Experience.mp3",
        chamber: "/static/audio/Yiruma-RiverFlowsInYou.mp3"
    };

    const HANDOFF_KEY = "chamber_audio_handoff";
    const MUTE_KEY = "chamber_audio_muted";

    class ChamberAudioController {
        constructor(options = {}) {
            this.tracks = { ...DEFAULT_TRACKS, ...(options.tracks || {}) };
            this.targetVolume = options.targetVolume ?? 0.3;
            this.fadeDurationMs = options.fadeDurationMs ?? 1200;
            this.muted = localStorage.getItem(MUTE_KEY) === "true";
            this.currentKey = null;
            this.activeIdx = 0;
            this.fadeRaf = null;
            this.unlockedGesture = false;

            this.players = [this._makePlayer(), this._makePlayer()];
            this._bindGestureUnlock();
        }

        _makePlayer() {
            const el = new Audio();
            el.loop = true;
            el.preload = "auto";
            el.volume = 0;
            el.muted = this.muted;
            el.addEventListener("error", () => {
                // Avoid noisy failures if audio path is still behind auth or missing
                console.debug("[ChamberAudio] Unable to load:", el.currentSrc || el.src);
            });
            return el;
        }

        _bindGestureUnlock() {
            const markUnlocked = () => {
                this.unlockedGesture = true;
                if (!this.muted && this.currentKey) {
                    const active = this._active();
                    if (active && active.paused && active.src) {
                        active.play().then(() => {
                            this._fade(null, active, this.targetVolume, 600);
                        }).catch(() => { });
                    }
                }
            };
            window.addEventListener("pointerdown", markUnlocked, { passive: true });
            window.addEventListener("keydown", markUnlocked, { passive: true });
        }

        _active() {
            return this.players[this.activeIdx];
        }

        _standby() {
            return this.players[1 - this.activeIdx];
        }

        _stopFade() {
            if (this.fadeRaf !== null) {
                cancelAnimationFrame(this.fadeRaf);
                this.fadeRaf = null;
            }
        }

        _fade(outEl, inEl, inGoal, durationMs) {
            this._stopFade();
            const startOut = outEl ? outEl.volume : 0;
            const startIn = inEl ? inEl.volume : 0;
            const startTime = performance.now();

            return new Promise((resolve) => {
                const tick = (now) => {
                    const rawT = Math.min(1, (now - startTime) / Math.max(1, durationMs));
                    const eased = rawT < 0.5
                        ? 2 * rawT * rawT
                        : 1 - Math.pow(-2 * rawT + 2, 2) / 2;

                    if (outEl && outEl !== inEl) {
                        outEl.volume = Math.max(0, startOut * (1 - eased));
                    }
                    if (inEl) {
                        inEl.volume = Math.max(0, Math.min(1, startIn + (inGoal - startIn) * eased));
                    }

                    if (rawT < 1) {
                        this.fadeRaf = requestAnimationFrame(tick);
                    } else {
                        this.fadeRaf = null;
                        if (outEl && outEl !== inEl && outEl.volume <= 0.005) {
                            outEl.pause();
                            outEl.currentTime = 0;
                        }
                        resolve();
                    }
                };
                this.fadeRaf = requestAnimationFrame(tick);
            });
        }

        async play(trackKey, { crossfade = true, durationMs = null } = {}) {
            const url = this.tracks[trackKey];
            if (!url) return false;

            const current = this._active();
            const sameTrack = this.currentKey === trackKey && current.src.endsWith(url);
            const dur = durationMs ?? (crossfade ? this.fadeDurationMs : 250);
            const goal = this.muted ? 0 : this.targetVolume;

            if (sameTrack && !current.paused) {
                current.muted = this.muted;
                if (!this.muted) {
                    await this._fade(null, current, goal, dur);
                }
                return true;
            }

            const next = sameTrack ? current : this._standby();
            if (!sameTrack) {
                next.pause();
                next.src = url;
                next.currentTime = 0;
                next.load();
            }

            next.muted = this.muted;
            next.volume = 0;

            try {
                await next.play();
                this.unlockedGesture = true;
            } catch (_) {
                // Browser may still require a direct click or backend auth may block /static/audio/*
                return false;
            }

            this.currentKey = trackKey;
            if (!sameTrack) {
                this.activeIdx = 1 - this.activeIdx;
            }

            await this._fade(sameTrack ? null : current, next, goal, dur);
            return true;
        }

        async fadeOutCurrent(durationMs = 900) {
            const current = this._active();
            if (!current || current.paused) return;
            await this._fade(current, null, 0, durationMs);
        }

        markChamberHandoff() {
            try {
                sessionStorage.setItem(HANDOFF_KEY, "1");
            } catch (_) { }
        }

        consumeChamberHandoff() {
            try {
                const active = sessionStorage.getItem(HANDOFF_KEY) === "1";
                if (active) sessionStorage.removeItem(HANDOFF_KEY);
                return active;
            } catch (_) {
                return false;
            }
        }

        async setMuted(muted) {
            this.muted = Boolean(muted);
            try {
                localStorage.setItem(MUTE_KEY, String(this.muted));
            } catch (_) { }

            for (const p of this.players) {
                p.muted = this.muted;
            }

            const active = this._active();
            if (!this.muted && this.currentKey) {
                if (active.paused) {
                    await this.play(this.currentKey, { crossfade: false, durationMs: 400 });
                } else {
                    await this._fade(null, active, this.targetVolume, 450);
                }
            }
            this._notifyButtons();
            return this.muted;
        }

        async toggleMute() {
            return this.setMuted(!this.muted);
        }

        _buttons = new Set();

        _notifyButtons() {
            for (const { el, onLabel, offLabel } of this._buttons) {
                if (!el.isConnected) continue;
                el.setAttribute("aria-pressed", String(this.muted));
                el.textContent = this.muted ? offLabel : onLabel;
            }
        }

        bindToggleButton(btn, { onLabel = "🎵 Sound On", offLabel = "🔇 Muted" } = {}) {
            if (!btn) return;
            const entry = { el: btn, onLabel, offLabel };
            this._buttons.add(entry);
            this._notifyButtons();

            btn.addEventListener("click", async (e) => {
                e.preventDefault();
                e.stopPropagation();
                await this.toggleMute();
            });
        }
    }

    window.chamberAudio = new ChamberAudioController({
        targetVolume: 0.3,
        fadeDurationMs: 1200
    });
})();