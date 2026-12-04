// Compatibility location for the runtime and existing Wasm probes. The canonical
// codec belongs to the package so optional consumers use the same definitions.
const std = @import("std");
const contract = @import("contract.zig");
const Input = @import("unpolished-peas").input.Input;
const codec = @import("unpolished-peas").preview.developer.BrowserInput;
pub const abi_version = codec.abi_version;
pub const legacy_bytes = codec.legacy_bytes;
pub const abi_bytes = codec.abi_bytes;
pub const request_marker = codec.request_marker;
pub const decode = codec.decode;

pub fn read(bytes: *[abi_bytes]u8, text_input_enabled: bool) ?Input.Snapshot {
    if (contract.pollInput() < legacy_bytes) return null;
    std.mem.writeInt(u32, bytes[0..4], request_marker, .little);
    std.mem.writeInt(u32, bytes[4..8], @intFromBool(text_input_enabled), .little);
    const written = contract.readInput(@intCast(@intFromPtr(bytes)), abi_bytes);
    if (written != abi_bytes and written != legacy_bytes) return null;
    return decode(bytes[0..written]) catch null;
}
