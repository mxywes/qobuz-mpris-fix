// ==UserScript==
// @name        Qobuz MPRIS/MediaSession fix
// @namespace   Violentmonkey Scripts
// @match       https://play.qobuz.com/*
// @run-at      document-start
// @grant       none
// @inject-into page
// @version     2.3
// @author      mxywes 
// @description Fixes Qobuz web player's MediaSession not updating properly (fixes MPRIS integration on Linux). Bonus: adds a precise numeric volume input. Last tested on 8.1.0-b019 (2026-02)
// @homepageURL https://github.com/mxywes/qobuz-mpris-fix
// @updateURL   https://github.com/mxywes/qobuz-mpris-fix/raw/main/qobuz-mpris-fix.user.js
// @downloadURL https://github.com/mxywes/qobuz-mpris-fix/raw/main/qobuz-mpris-fix.user.js
// ==/UserScript==

function main() {

  // ─── Shared infrastructure ─────────────────────────────────────────────────
  // Redux store acquisition, audio element capture, and the main bootstrap loop 

  var _setInterval = window.setInterval.bind(window);

  var audioElement = null;
  var store = null;

  function getRootFiber() {
    var el = document.querySelector("#root");
    if (!el) return null;
    var keys = Object.keys(el);
    var containerKey = keys.find(function(k) {
      return k.startsWith("__reactContainer");
    });
    if (containerKey) return el[containerKey];
    if (el._reactRootContainer) {
      var internal = el._reactRootContainer._internalRoot || el._reactRootContainer;
      if (internal && internal.current) return internal.current;
    }
    var fiberKey = keys.find(function(k) {
      return k.startsWith("__reactFiber$");
    });
    if (fiberKey) return el[fiberKey];
    return null;
  }

  function isReduxStore(obj) {
    return obj && typeof obj.getState === "function" && typeof obj.subscribe === "function" && typeof obj.dispatch === "function";
  }

  function findStoreInFiber(fiber) {
    if (fiber.pendingProps && isReduxStore(fiber.pendingProps.store)) return fiber.pendingProps.store;
    if (fiber.memoizedProps && isReduxStore(fiber.memoizedProps.store)) return fiber.memoizedProps.store;
    if (fiber.stateNode && isReduxStore(fiber.stateNode.store)) return fiber.stateNode.store;
    if (fiber.memoizedState) {
      var hook = fiber.memoizedState;
      while (hook) {
        var val = hook.memoizedState;
        if (val && isReduxStore(val.store)) return val.store;
        if (isReduxStore(val)) return val;
        hook = hook.next;
      }
    }
    return null;
  }

  function getReduxStore() {
    var root = getRootFiber();
    if (!root) return null;
    var visited = 0;
    var stack = [root];
    while (stack.length > 0) {
      var fiber = stack.pop();
      visited++;
      var found = findStoreInFiber(fiber);
      if (found) return found;
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
      if (visited > 500) return null;
    }
    return null;
  }

  // ─── Feature: MediaSession metadata & playback state ─────────────────────────
  // Intercepts MediaSession metadata writes to keep MPRIS in sync with
  // the Redux player state (track info, play/pause).

  var cachedMetadata = null;
  var lastTrackId = null;
  var lastPlaybackState = null;

  var desc =
    Object.getOwnPropertyDescriptor(MediaSession.prototype, "metadata") ||
    Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(navigator.mediaSession),
      "metadata"
    );

  Object.defineProperty(navigator.mediaSession, "metadata", {
    get: function() {
      return desc.get.call(this);
    },
    set: function(value) {
      cachedMetadata = value;
      desc.set.call(this, value);
    },
    configurable: true,
    enumerable: true,
  });

  function setMetadata(md) {
    cachedMetadata = md;
    desc.set.call(navigator.mediaSession, md);
  }

  function reassertMetadata() {
    if (cachedMetadata) {
      desc.set.call(navigator.mediaSession, cachedMetadata);
    }
  }

  function readTrackFromStore() {
    if (!store) return null;
    try {
      var state = store.getState();
      var trackId = state.player && state.player.currentTrack && state.player.currentTrack.id;
      if (!trackId) return null;
      var dict = state.dictionnary;
      if (!dict) return null;
      var track = dict.tracks && dict.tracks.data && dict.tracks.data[trackId];
      if (!track) return null;
      var release = track.releaseId && dict.releases && dict.releases.data && dict.releases.data[track.releaseId];
      var title = track.title || "";
      var version = track.version || null;
      var displayTitle = version ? title + " (" + version + ")" : title;
      var artist = "";
      if (track.interpreters && track.interpreters.length > 0) {
        artist = track.interpreters[0].name ? track.interpreters[0].name.display || track.interpreters[0].name : "";
      }
      var albumTitle = "";
      var albumArt = null;
      if (release) {
        var rv = release.version || null;
        albumTitle = release.title || "";
        if (rv) albumTitle = albumTitle + " (" + rv + ")";
        if (release.image && release.image.large) albumArt = release.image.large;
        if (!artist && release.artists && release.artists.length > 0) {
          var a = release.artists[0];
          artist = a.name ? a.name.display || a.name : "";
        }
      }
      return {
        id: trackId,
        title: displayTitle,
        artist: artist,
        album: albumTitle,
        artwork: albumArt,
      };
    } catch (e) {
      return null;
    }
  }

  function syncFromStore() {
    var info = readTrackFromStore();
    if (!info || info.id === lastTrackId) return;
    lastTrackId = info.id;
    setMetadata(new MediaMetadata({
      title: info.title,
      artist: info.artist,
      album: info.album,
      artwork: info.artwork ? [{ src: info.artwork, sizes: "600x600", type: "image/jpeg" }] : [],
    }));
  }

  function syncPlaybackState() {
    if (!store) return;
    try {
      var state = store.getState();
      var ps = (state.player && state.player.playingState || "").toLowerCase();
      var mapped = null;
      if (ps === "play" || ps === "playing") {
        mapped = "playing";
      } else if (ps === "paused" || ps === "pause" || ps === "stopped") {
        mapped = "paused";
      }
      if (mapped && mapped !== lastPlaybackState) {
        lastPlaybackState = mapped;
        navigator.mediaSession.playbackState = mapped;
      }
    } catch (e) {}
  }

  function onAudioCaptured(audio) {
    if (audioElement === audio) return;
    audioElement = audio;
    audio.addEventListener("play", function() {
      navigator.mediaSession.playbackState = "playing";
      reassertMetadata();
    });
    audio.addEventListener("playing", function() {
      navigator.mediaSession.playbackState = "playing";
    });
    audio.addEventListener("pause", function() {
      navigator.mediaSession.playbackState = "paused";
    });
  }

  var _Audio = window.Audio;
  window.Audio = function() {
    var a = new _Audio();
    onAudioCaptured(a);
    return a;
  };
  window.Audio.prototype = _Audio.prototype;

  var _createElement = document.createElement.bind(document);
  document.createElement = function(tag) {
    var el = _createElement.apply(document, arguments);
    if (tag.toLowerCase() === "audio") {
      onAudioCaptured(el);
    }
    return el;
  };

  var _nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function() {
    if (!audioElement && this instanceof HTMLAudioElement) {
      onAudioCaptured(this);
    }
    var result = _nativePlay.call(this);
    navigator.mediaSession.playbackState = "playing";
    reassertMetadata();
    return result instanceof Promise ? result : Promise.resolve();
  };

  var _nativePause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function() {
    _nativePause.call(this);
    navigator.mediaSession.playbackState = "paused";
  };

  // ─── Feature: Precise volume control ──────────────────────────────────
  // Injects a numeric input next to the volume slider, synced
  // bidirectionally with the Redux store and audio element.

  var volumeInput = null;

  function readVolumeFromStore() {
    if (!store) return 100;
    try {
      var state = store.getState();
      var ao = state.audioOutputs;
      return ao.dictionnary[ao.current].settings.volume;
    } catch (e) {
      return 100;
    }
  }

  function setVolume(n) {
    n = Math.max(0, Math.min(100, n));
    if (store) {
      store.dispatch({ type: "audioOutputs/setCurrentSettings", payload: { volume: n } });
    }
    if (audioElement) {
      audioElement.volume = n / 100;
    }
  }

  function injectVolumeInput() {
    var slider = document.querySelector(".player__settings-volume-slider");
    if (!slider) return null;
    var container = slider.closest(".player__settings-volume") || slider.parentElement;
    if (!container) return null;
    var input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.max = "100";
    input.step = "1";
    input.style.cssText =
      "width:3ch;font:inherit;font-size:11px;background:transparent;color:#999;" +
      "border:none;text-align:center;outline:none;" +
      "padding:0;margin-left:2px;margin-right:6px;-moz-appearance:textfield;" +
      "appearance:textfield;";
    container.style.marginRight = "0";
    input.addEventListener("input", function() {
      var v = parseInt(input.value, 10);
      if (!isNaN(v)) setVolume(v);
    });
    function onVolumeWheel(e) {
      e.preventDefault();
      var v = readVolumeFromStore();
      v += e.deltaY < 0 ? 1 : -1;
      v = Math.max(0, Math.min(100, v));
      input.value = v;
      setVolume(v);
    }
    input.addEventListener("wheel", onVolumeWheel, { passive: false });
    slider.addEventListener("wheel", onVolumeWheel, { passive: false });
    input.addEventListener("change", function() {
      var v = parseInt(input.value, 10);
      if (isNaN(v)) { input.value = readVolumeFromStore(); return; }
      v = Math.max(0, Math.min(100, v));
      input.value = v;
      setVolume(v);
    });
    container.parentElement.insertBefore(input, container.nextSibling);
    return input;
  }

  // ─── Bootstrap ────────────────────────────────────────────────────────

  function onStoreAcquired() {
    window.__QOBUZ_STORE__ = store;

    // MPRIS
    syncFromStore();
    syncPlaybackState();

    store.subscribe(function() {
      // MPRIS
      syncFromStore();
      syncPlaybackState();
      // Volume
      if (volumeInput && document.activeElement !== volumeInput) {
        var v = readVolumeFromStore();
        if (parseInt(volumeInput.value, 10) !== v) volumeInput.value = v;
      }
    });

    // Volume: wait for player DOM
    var pollId = _setInterval(function() {
      if (volumeInput) { clearInterval(pollId); return; }
      volumeInput = injectVolumeInput();
      if (volumeInput) {
        volumeInput.value = readVolumeFromStore();
        clearInterval(pollId);
      }
    }, 500);
  }

  _setInterval(function() {
    try {
      if (store) return;
      store = getReduxStore();
      if (store) onStoreAcquired();
    } catch (e) {}
  }, 500);
}

var s = document.createElement("script");
s.textContent = "(" + main.toString() + ")()";
document.documentElement.appendChild(s);
