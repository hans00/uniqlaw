// Entry of the single-file build (scripts/build.sh): GPUIX's native renderer is embedded in the binary and its loader
// is pointed at it (napi-rs picks the platform package at run time, which a compiled binary can't resolve).
// @ts-expect-error: a native module, embedded as a file
import nativePath from "@gpuix/native-linux-x64-gnu/gpuix-native.linux-x64-gnu.node" with { type: "file" };

process.env.NAPI_RS_NATIVE_LIBRARY_PATH ??= nativePath as string;
await import("./main.tsx");
