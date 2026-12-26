// Sample apps the tests of the shared module, the renderer and the daemon all use.
import type { Component, Json } from "../src/app/apps-model.ts";

/** A living room: every composite, a sensor row and a chart. Actions: the names in LIVING_ROOM_ACTIONS. */
export const LIVING_ROOM_ACTIONS = ["light", "brightness", "color", "set-temp", "set-mode", "media", "scene", "key", "refresh", "cover"];
export const LIVING_ROOM_DATA: Json = {
  light: { on: true, brightness: 60, colorTemp: 3000 },
  ac: { target: 24.5, current: 26.1, humidity: 55, mode: "cool" },
  media: { title: "Blue in Green", artist: "Miles Davis", position: 42, duration: 337, volume: 30 },
  scenes: [{ name: "Movie", id: "movie" }, { name: "Dinner", id: "dinner" }],
  history: [{ t: "10:00", temp: 25.2, hum: 50 }, { t: "11:00", temp: 25.9, hum: 52 }, { t: "12:00", temp: 26.1, hum: 55 }],
  cover: { position: 40 },
};
export const LIVING_ROOM_UI: Component[] = [
  { id: "root", component: "Column", children: ["tabs"] },
  { id: "tabs", component: "Tabs", tabs: [{ title: "Controls", child: "controls" }, { title: "Sensors", child: "sensors" }] },
  { id: "controls", component: "Column", children: ["light_card", "ac_card", "media_card", "scenes", "pad", "blind"] },
  { id: "light_card", component: "Card", child: "light" },
  { id: "light", component: "LightControl", label: "Ceiling light", on: { "@path": "/light/on" }, brightness: { "@path": "/light/brightness" }, colorTemp: { "@path": "/light/colorTemp" },
    swatches: ["#ffb347", "#ffffff", "#9ad1ff"], action: { event: { name: "light", context: { entity: "light.ceiling" } } },
    brightnessAction: { event: { name: "brightness", context: { entity: "light.ceiling" } } }, colorAction: { event: { name: "color", context: { entity: "light.ceiling" } } } },
  { id: "ac_card", component: "Card", child: "ac" },
  { id: "ac", component: "Thermostat", label: "Air conditioner", target: { "@path": "/ac/target" }, current: { "@path": "/ac/current" }, humidity: { "@path": "/ac/humidity" }, min: 18, max: 30, step: 0.5,
    mode: { "@path": "/ac/mode" }, modes: [{ label: "Cool", value: "cool" }, { label: "Heat", value: "heat" }, { label: "Off", value: "off" }],
    action: { event: { name: "set-temp" } }, modeAction: { event: { name: "set-mode" } } },
  { id: "media_card", component: "Card", child: "media" },
  { id: "media", component: "MediaControls", title: { "@path": "/media/title" }, subtitle: { "@path": "/media/artist" }, position: { "@path": "/media/position" }, duration: { "@path": "/media/duration" },
    volume: { "@path": "/media/volume" }, playAction: { event: { name: "media", context: { do: "play" } } }, pauseAction: { event: { name: "media", context: { do: "pause" } } },
    nextAction: { event: { name: "media", context: { do: "next" } } }, previousAction: { event: { name: "media", context: { do: "previous" } } } },
  { id: "scenes", component: "ButtonGrid", columns: 2, buttons: [
    { label: "Movie", icon: "play", action: { event: { name: "scene", context: { id: "movie" } } } },
    { label: "All off", action: { event: { name: "scene", context: { id: "off" } } }, confirm: "Turn everything off?" }] },
  { id: "pad", component: "DPad", upAction: { event: { name: "key", context: { key: "up" } } }, downAction: { event: { name: "key", context: { key: "down" } } },
    leftAction: { event: { name: "key", context: { key: "left" } } }, rightAction: { event: { name: "key", context: { key: "right" } } }, okAction: { event: { name: "key", context: { key: "ok" } } } },
  { id: "blind", component: "CoverControl", label: "Blind", position: { "@path": "/cover/position" }, openAction: { event: { name: "cover", context: { do: "open" } } },
    closeAction: { event: { name: "cover", context: { do: "close" } } }, positionAction: { event: { name: "cover", context: { do: "set" } } } },
  { id: "sensors", component: "Column", children: ["stats", "gauge", "chart", "table", "reload"] },
  { id: "stats", component: "Grid", columns: 2, children: ["temp", "hum"] },
  { id: "temp", component: "Stat", label: "Temperature", value: { "@path": "/ac/current" }, unit: "°C", trend: "up", sparkline: { "@path": "/history" } },
  { id: "hum", component: "Stat", label: "Humidity", value: { "@path": "/ac/humidity" }, unit: "%" },
  { id: "gauge", component: "Gauge", label: "Humidity", value: { "@path": "/ac/humidity" }, min: 0, max: 100, unit: "%", segments: [{ to: 40, tone: "warning" }, { to: 70, tone: "success" }, { to: 100, tone: "error" }] },
  { id: "chart", component: "Chart", type: "line", data: { "@path": "/history" }, x: "t", series: [{ key: "temp", label: "°C" }, { key: "hum", label: "%" }] },
  { id: "table", component: "Table", rows: { "@path": "/history" }, columns: [{ key: "t", label: "Time", sortable: true }, { key: "temp", label: "°C", kind: "number", sortable: true }, { key: "hum", label: "Humidity", kind: "progress", max: 100 }] },
  { id: "reload", component: "Button", child: "reload_text", action: { event: { name: "refresh" } }, variant: "borderless" },
  { id: "reload_text", component: "Text", text: "Refresh" },
];
