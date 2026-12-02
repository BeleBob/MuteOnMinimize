// Mute on Minimize: tells the muteonminimized service which processes to mute
// or damp, based on their windows.
//
// Windows are grouped by PID: windows of one process (e.g. a browser and its
// web app windows) share their audio. With MuteInBackground, a process is
// muted when at least one of its windows belongs to a selected application and
// none of its windows is in front: either all are minimized, or another window
// was activated after them on every screen they are on. When its front window
// is on another monitor than the focused one, and DuckOnOtherScreens is on, it
// is only damped instead. So Alt+Tab mutes a game, working on a second monitor
// turns its volume down, and coming back raises it again. The service also
// mutes the streams of child processes.
//
// Applications are selected on the settings page, from a window's menu, or
// with a shortcut on the active window.

const SERVICE = "io.github.belebob.MuteOnMinimize";
const PATH = "/io/github/belebob/MuteOnMinimize";
const INTERFACE = "io.github.belebob.MuteOnMinimize1";

let applications = new Set();
let muteInBackground = true;
let duckOnOtherScreens = true;
// The volume to keep while damping, in percent.
let duckPercentage = 40;
// Windows by recency of activation, most recent first.
let recent = [];
// Last list sent to the service, as a string; null forces the next send.
let lastSent = null;
// English text -> text in the session language. KWin's JavaScript has no
// i18n functions, so the service reads the script's gettext catalog for us.
let translations = {};

function tr(text) {
    return translations[text] || text;
}

function loadConfig() {
    applications = new Set(
        String(readConfig("Applications", ""))
            .split(/[\s,;]+/)
            .map((name) => name.trim().toLowerCase())
            .filter((name) => name.length > 0)
    );
    muteInBackground = String(readConfig("MuteInBackground", true)) !== "false";
    duckOnOtherScreens = String(readConfig("DuckOnOtherScreens", true)) !== "false";
    duckPercentage = clampPercentage(readConfig("DuckPercentage", 40));
}

function clampPercentage(value) {
    const percent = Number(value);
    if (!isFinite(percent)) {
        return 40;
    }
    return Math.max(0, Math.min(100, Math.round(percent)));
}

// Every name a window can be selected by.
function namesOf(window) {
    return [window.resourceClass, window.resourceName, window.desktopFileName]
        .map((name) => String(name || "").toLowerCase())
        .filter((name) => name.length > 0);
}

// The name stored when a window is selected: its class, as Window Rules
// shows it.
function primaryName(window) {
    return namesOf(window)[0] || "";
}

function isSelected(window) {
    return namesOf(window).some((name) => applications.has(name));
}

// Windows a user can see and restore; panels, the desktop, notifications,
// popups and the like do not count.
function isAppWindow(window) {
    return window.normalWindow || window.dialog || window.utility;
}

function isOnCurrentDesktop(window) {
    const onDesktop = window.onAllDesktops || window.desktops.length === 0 ||
        window.desktops.includes(workspace.currentDesktopForScreen(window.output));
    const inActivity = window.activities.length === 0 ||
        window.activities.includes(workspace.currentActivity);
    return onDesktop && inActivity;
}

// The PID in front of each screen: the most recently activated app window
// there that is shown, by screen name.
function frontPidsByScreen() {
    const screens = new Set();
    const byScreen = new Map();
    for (const window of recent) {
        if (!isAppWindow(window) || window.minimized || !window.output || !isOnCurrentDesktop(window)) {
            continue;
        }
        const name = window.output.name;
        if (!screens.has(name)) {
            screens.add(name);
            byScreen.set(name, window.pid);
        }
    }
    return byScreen;
}

// The screen the focused window is on, or null when there is nothing to focus.
function activeScreenName() {
    const window = workspace.activeWindow;
    if (!window || !isAppWindow(window) || !window.output) {
        return null;
    }
    return window.output.name;
}

// `closing` is a window being removed, which may still be listed. Returns the
// PIDs to mute and the PIDs to only damp.
function computePids(closing) {
    const front = muteInBackground ? frontPidsByScreen() : null;
    const activeScreen = activeScreenName();
    const byPid = new Map();
    for (const window of workspace.windowList()) {
        if (window === closing || !isAppWindow(window) || !(window.pid > 1)) {
            continue;
        }
        const entry = byPid.get(window.pid) || { selected: false, allMinimized: true };
        entry.selected = entry.selected || isSelected(window);
        entry.allMinimized = entry.allMinimized && window.minimized;
        byPid.set(window.pid, entry);
    }
    const muted = [];
    const ducked = [];
    for (const [pid, entry] of byPid) {
        if (!entry.selected) {
            continue;
        }
        if (entry.allMinimized) {
            muted.push(pid);
            continue;
        }
        if (!front) {
            continue; // MuteInBackground off: only minimized windows mute.
        }
        const screens = [];
        for (const [name, frontPid] of front) {
            if (frontPid === pid) {
                screens.push(name);
            }
        }
        if (screens.length === 0) {
            muted.push(pid);
        } else if (duckOnOtherScreens && activeScreen !== null && !screens.includes(activeScreen)) {
            ducked.push(pid);
        }
    }
    return { muted: muted.sort((a, b) => a - b), ducked: ducked.sort((a, b) => a - b) };
}

function update(closing) {
    const state = computePids(closing);
    const level = duckOnOtherScreens ? duckPercentage : 100;
    const key = state.muted.join(",") + "|" + state.ducked.join(",") + "|" + level;
    if (key === lastSent) {
        return;
    }
    lastSent = key;
    callDBus(SERVICE, PATH, INTERFACE, "SetStreams", state.muted, state.ducked, level);
}

// Selects or deselects a window's application and saves the list.
function toggle(window) {
    if (!window || !isAppWindow(window) || !primaryName(window)) {
        return;
    }
    const wasSelected = isSelected(window);
    if (wasSelected) {
        namesOf(window).forEach((name) => applications.delete(name));
    } else {
        applications.add(primaryName(window));
    }
    // Scripts cannot write their config; the service stores it in kwinrc.
    callDBus(SERVICE, PATH, INTERFACE, "SetApplications", Array.from(applications).join(", "));

    const message = wasSelected ? tr("%1: not muted when minimized") : tr("%1: muted when minimized");
    callDBus("org.kde.plasmashell", "/org/kde/osdService", "org.kde.osdService", "showText",
        wasSelected ? "audio-volume-high" : "audio-volume-muted",
        message.replace("%1", primaryName(window)));
    update();
}

function watch(window) {
    for (const changed of [window.minimizedChanged, window.outputChanged, window.desktopsChanged, window.activitiesChanged]) {
        changed.connect(() => update());
    }
}

loadConfig();
// Until windows get activated, the stacking order is the best guess.
recent = workspace.windowList().slice().sort((a, b) => b.stackingOrder - a.stackingOrder);
workspace.windowList().forEach(watch);
workspace.windowAdded.connect((window) => {
    watch(window);
    update();
});
workspace.windowRemoved.connect((window) => {
    recent = recent.filter((other) => other !== window);
    update(window);
});
workspace.windowActivated.connect((window) => {
    if (window) {
        recent = [window].concat(recent.filter((other) => other !== window));
    }
    update();
});
workspace.currentDesktopChanged.connect(() => update());
workspace.currentActivityChanged.connect(() => update());
options.configChanged.connect(() => {
    loadConfig();
    update();
});

// A checkable entry in the window menu (Alt+F3, or right click on the title
// bar). Its text is built when the menu opens, after translations arrived.
registerUserActionsMenu((window) => {
    if (!isAppWindow(window) || !primaryName(window)) {
        return null;
    }
    return {
        text: tr("Mute when minimized"),
        checkable: true,
        checked: isSelected(window),
        triggered: () => toggle(window),
    };
});

// The shortcut's name is shown in System Settings, so register it once the
// translations are known. Without the service nothing works anyway.
callDBus(SERVICE, PATH, INTERFACE, "Translations", (json) => {
    try {
        translations = JSON.parse(json) || {};
    } catch (error) {
        console.log("Mute on Minimize: bad translations: " + error);
    }
    registerShortcut("MuteOnMinimizeToggle", tr("Mute on Minimize: toggle for the active window"),
        "Meta+Ctrl+M", () => toggle(workspace.activeWindow));
});

// Always send the initial state, even if empty: it clears whatever a previous
// KWin instance left behind.
update();
