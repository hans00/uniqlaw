// Computer use on existing GUI driver MCP servers (docs §18.5).
import { agentDesktop } from "./agent-desktop.ts";
import { cuaDriver } from "./cua-driver.ts";
import type { DriverDescriptor } from "./descriptor.ts";

export * from "./connection.ts";
export * from "./container.ts";
export * from "./control.ts";
export * from "./descriptor.ts";
export * from "./guard.ts";
export * from "./play.ts";
export * from "./rfb.ts";
export * from "./rfb-picture.ts";
export * from "./screen.ts";
export { screenLocked } from "./screen-lock.ts";
export * from "./shots.ts";
export * from "./task.ts";
export { agentDesktop, cuaDriver };
export const DRIVERS: Record<string, DriverDescriptor> = { [agentDesktop.name]: agentDesktop, [cuaDriver.name]: cuaDriver };
