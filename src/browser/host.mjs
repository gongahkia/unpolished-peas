import {createBrowserInput} from "./input.mjs";
import {createBrowserAudio} from "./audio.mjs";
import {stableAudioAssetDiagnostic} from "./audio_asset.mjs";
import {createBrowserStorage} from "./storage.mjs";
import {createBrowserArtifacts} from "./artifacts.mjs";
import {createDebugFont, debugFontAssetDiagnostic, forEachDebugFontGlyph} from "./debug_font.mjs";
import {decodeStableImage, stableImageAssetDiagnostic} from "./image_asset.mjs";
import {createWebGpuBackend} from "./webgpu_backend.mjs";
import {browserTarget} from "./renderer_diagnostics.mjs";

function localStorageOrNull() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export const AbiVersion = 6;

export const ResourceKind = Object.freeze({
  buffer: 0,
  texture: 1,
  program: 2,
  framebuffer: 3,
});

export const Status = Object.freeze({
  ok: 0,
  invalidArgument: -1,
  unavailable: -2,
  rejected: -3,
});

const maxParticleInstances = 65536;

export function createBrowserHost({
  canvas,
  memory = new WebAssembly.Memory({initial: 32}),
  console: logger = globalThis.console,
  requestAnimationFrame: requestFrame = globalThis.requestAnimationFrame?.bind(globalThis),
  cancelAnimationFrame: cancelFrame = globalThis.cancelAnimationFrame?.bind(globalThis),
  document: documentRef = globalThis.document,
  window: windowRef = globalThis.window,
  navigator: navigatorRef = globalThis.navigator,
  ResizeObserver: ResizeObserverImpl = globalThis.ResizeObserver,
  AudioContext: AudioContextImpl = globalThis.AudioContext ?? globalThis.webkitAudioContext,
  fetch: fetchImpl = globalThis.fetch?.bind(globalThis),
  fontFixture,
  storage: storageRef,
  storageNamespace = "unpolished-peas:v1",
  logging = null,
} = {}) {
  let gl = null;
  const safari = browserTarget(navigatorRef) === "safari";
  let webgpu = null;
  let webgpuDeviceLossHandler = null;
  let contextLost = false;
  let logicalWidth = 0;
  let logicalHeight = 0;
  let primitivePipeline = null;
  let spritePipeline = null;
  let surfacePipeline = null;
  let particlePipeline = null;
  const materialPipelines = new Map();
  const materialTextures = new Map();
  let pendingMaterial = null;
  let frameTargets = [];
  let frameTargetIndex = 0;
  let spriteBatch = null;
  let clip = null;
  const clipStack = [];
  let blend = 0;
  const blendStack = [];
  let camera = null;
  let presentationMode = 0;
  let runtime = null;
  const scheduledFrames = new Map();
  let lifecyclePhase = "idle";
  let lifecycleGeneration = 0;
  let recoveryCount = 0;
  let needsResourceRecovery = false;
  let nextHandle = 1;
  const resources = new Map();
  let debugFont = fontFixture === undefined ? null : createDebugFont(fontFixture);
  let debugFontTexture = 0;
  let canvasTexture = 0;
  const input = createBrowserInput({
    canvas,
    document: documentRef,
    window: windowRef,
    navigator: navigatorRef,
    ResizeObserver: ResizeObserverImpl,
    mapCanvas: (x, y) => framebufferToCanvas(x, y, canvas?.width ?? 0, canvas?.height ?? 0),
  });
  const audio = createBrowserAudio({canvas, window: windowRef, AudioContext: AudioContextImpl});
  const storage = createBrowserStorage({storage: storageRef === undefined ? localStorageOrNull() : storageRef, namespace: storageNamespace});
  const onLogEvent = (event) => {
    const sink = event.level === "err" || event.level === "fatal" ? "error" : event.level === "warn" ? "warn" : "info";
    logger?.[sink]?.(`unpolished-peas session=${event.session_id} frame=${event.frame_id} ${event.level}/${event.category}: ${event.message} fields=${JSON.stringify(event.fields)}`);
  };
  let artifacts;
  const encodeScreenshot = safari ? captureSafariScreenshot : undefined;
  try { artifacts = createBrowserArtifacts({canvas, encodeScreenshot, logging, onEvent: onLogEvent}); }
  catch (error) {
    try { logger?.warn?.("unpolished-peas logging disabled: " + error.message); } catch {}
    artifacts = createBrowserArtifacts({canvas, encodeScreenshot});
  }
  function note(level, category, message, fields) {
    if (artifacts.logEnabled) return artifacts.log(level, category, message, fields);
    return false;
  }
  function rendererError(message, operation) {
    if (!artifacts.logEnabled || !note("err", "render", message, {operation})) logger?.error?.(message);
    artifacts.failure("render", message, operation);
  }
  note("info", "engine", "browser host created");

  function removeResource(handle, release) {
    const resource = resources.get(handle);
    if (!resource) return;
    if (release && gl && resource.value) {
      switch (resource.kind) {
        case ResourceKind.buffer: gl.deleteBuffer(resource.value); break;
        case ResourceKind.texture: gl.deleteTexture(resource.value); break;
        case ResourceKind.program: gl.deleteProgram(resource.value); break;
        case ResourceKind.framebuffer: gl.deleteFramebuffer(resource.value); break;
      }
    }
    resources.delete(handle);
  }

  function removeAllResources(release) {
    for (const handle of [...resources.keys()]) removeResource(handle, release);
  }

  function invalidateResourceValues() {
    for (const resource of resources.values()) resource.value = null;
  }

  function cancelScheduledFrames() {
    for (const token of scheduledFrames.keys()) cancelFrame?.(token);
    scheduledFrames.clear();
  }

  function scheduleFrame() {
    if (!requestFrame || contextLost || lifecyclePhase === "destroyed") return 0;
    let token = 0;
    token = requestFrame((timestamp) => {
      scheduledFrames.delete(token);
      if (!contextLost) {
        if (artifacts.logEnabled) artifacts.beginFrame();
        runtime?.up_browser_frame?.(timestamp);
      }
    });
    if (!Number.isInteger(token) || token < 0) return 0;
    scheduledFrames.set(token, true);
    return token;
  }

  function cancelScheduledFrame(token) {
    if (!scheduledFrames.delete(token)) return;
    cancelFrame?.(token);
  }

  function restoreResources() {
    for (const resource of resources.values()) {
      const value = createResourceValue(resource.kind, resource.byteLength);
      if (!value) return false;
      resource.value = value;
      if (resource.kind !== ResourceKind.texture || !resource.pixels) continue;
      gl.bindTexture(gl.TEXTURE_2D, value);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, resource.sampling === 0 ? gl.NEAREST : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, resource.sampling === 0 ? gl.NEAREST : gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, resource.width, resource.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, resource.pixels);
    }
    return true;
  }

  function releasePrimitivePipeline(release) {
    if (!primitivePipeline) return;
    if (release && gl) {
      gl.deleteBuffer(primitivePipeline.buffer);
      gl.deleteProgram(primitivePipeline.program);
    }
    primitivePipeline = null;
  }

  function releaseSpritePipeline(release) {
    if (release && gl) for (const pipeline of [spritePipeline, surfacePipeline]) if (pipeline) {
      gl.deleteBuffer(pipeline.buffer);
      gl.deleteProgram(pipeline.program);
    }
    spritePipeline = null;
    surfacePipeline = null;
  }

  function releaseParticlePipeline(release) {
    if (!particlePipeline) return;
    if (release && gl) {
      gl.deleteBuffer(particlePipeline.baseBuffer);
      gl.deleteBuffer(particlePipeline.instanceBuffer);
      gl.deleteProgram(particlePipeline.program);
    }
    particlePipeline = null;
  }

  function releaseMaterialPipelines(release) {
    if (release && gl) {
      for (const pipeline of materialPipelines.values()) {
        gl.deleteBuffer(pipeline.buffer);
        gl.deleteProgram(pipeline.program);
        for (const buffer of pipeline.uniformBuffers.values()) gl.deleteBuffer(buffer);
      }
    }
    materialPipelines.clear();
    pendingMaterial = null;
  }

  function releaseMaterialTextures(release) {
    if (release && gl) for (const texture of materialTextures.values()) gl.deleteTexture(texture.value);
    materialTextures.clear();
  }

  function releaseFrameTargets(release) {
    if (release && gl) for (const target of frameTargets) {
      gl.deleteFramebuffer(target.framebuffer);
      gl.deleteTexture(target.texture);
    }
    frameTargets = [];
    frameTargetIndex = 0;
  }

  function createFrameTargets() {
    if (!gl || logicalWidth <= 0 || logicalHeight <= 0) return false;
    releaseFrameTargets(true);
    const targets = [];
    for (let index = 0; index < 2; index += 1) {
      const texture = gl.createTexture();
      const framebuffer = gl.createFramebuffer();
      if (!texture || !framebuffer) {
        for (const target of targets) {
          gl.deleteFramebuffer(target.framebuffer);
          gl.deleteTexture(target.texture);
        }
        if (framebuffer) gl.deleteFramebuffer(framebuffer);
        if (texture) gl.deleteTexture(texture);
        return false;
      }
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, logicalWidth, logicalHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        gl.deleteFramebuffer(framebuffer);
        gl.deleteTexture(texture);
        for (const target of targets) {
          gl.deleteFramebuffer(target.framebuffer);
          gl.deleteTexture(target.texture);
        }
        return false;
      }
      targets.push({texture, framebuffer});
    }
    frameTargets = targets;
    frameTargetIndex = 0;
    return true;
  }

  function wasmBytes(pointer, byteLength) {
    if (!Number.isInteger(pointer) || !Number.isInteger(byteLength) || pointer < 0 || byteLength < 0 || pointer > memory.buffer.byteLength - byteLength) return null;
    return new Uint8Array(memory.buffer, pointer, byteLength);
  }

  function compileShader(type, source) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    rendererError(`unpolished-peas browser: WebGL shader compilation failed: ${gl.getShaderInfoLog(shader) ?? "unknown error"}`, "compileShader");
    gl.deleteShader(shader);
    return null;
  }

  function ensurePrimitivePipeline() {
    if (!gl || contextLost) return null;
    if (primitivePipeline) return primitivePipeline;
    const vertex = compileShader(gl.VERTEX_SHADER, `#version 300 es
      layout(location = 0) in vec2 in_position;
      layout(location = 1) in vec4 in_color;
      out vec4 out_color;
      void main() { gl_Position = vec4(in_position, 0.0, 1.0); out_color = in_color; }`);
    if (!vertex) return null;
    const fragment = compileShader(gl.FRAGMENT_SHADER, `#version 300 es
      precision mediump float;
      in vec4 out_color;
      out vec4 fragment_color;
      void main() { fragment_color = out_color; }`);
    if (!fragment) {
      gl.deleteShader(vertex);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      rendererError(`unpolished-peas browser: WebGL program link failed: ${gl.getProgramInfoLog(program) ?? "unknown error"}`, "linkProgram");
      gl.deleteProgram(program);
      return null;
    }
    const buffer = gl.createBuffer();
    if (!buffer) {
      gl.deleteProgram(program);
      return null;
    }
    primitivePipeline = {program, buffer};
    return primitivePipeline;
  }

  function ensureSpritePipeline(surfaceMode = false) {
    if (!gl || contextLost) return null;
    const existing = surfaceMode ? surfacePipeline : spritePipeline;
    if (existing) return existing;
    const vertex = compileShader(gl.VERTEX_SHADER, `#version 300 es
      layout(location = 0) in vec2 in_position;
      layout(location = 1) in vec2 in_uv;
      layout(location = 2) in vec4 in_tint;
      out vec2 out_uv;
      out vec4 out_tint;
      void main() { gl_Position = vec4(in_position, 0.0, 1.0); out_uv = in_uv; out_tint = in_tint; }`);
    if (!vertex) return null;
    const fragment = compileShader(gl.FRAGMENT_SHADER, surfaceMode ? `#version 300 es
      precision highp float;
      precision highp int;
      uniform highp sampler2D sprite_texture;
      uniform ivec4 surface_rectangle;
      uniform int surface_sampling;
      uniform int surface_height;
      in vec2 out_uv;
      in vec4 out_tint;
      out vec4 fragment_color;
      void main() {
        vec4 value;
        if (surface_sampling == 0) {
          ivec2 position = ivec2(int(gl_FragCoord.x), surface_height - 1 - int(gl_FragCoord.y)) - surface_rectangle.xy;
          ivec2 size = textureSize(sprite_texture, 0);
          ivec2 coordinate = position * size / surface_rectangle.zw;
          value = texelFetch(sprite_texture, clamp(coordinate, ivec2(0), size - 1), 0);
        } else value = texture(sprite_texture, out_uv);
        uvec4 source = uvec4(floor(clamp(value, 0.0, 1.0) * 255.0 + 0.5));
        uvec4 tint = uvec4(floor(clamp(out_tint, 0.0, 1.0) * 255.0 + 0.5));
        fragment_color = vec4(source * tint / 255u) / 255.0;
      }` : `#version 300 es
      precision mediump float;
      uniform sampler2D sprite_texture;
      in vec2 out_uv;
      in vec4 out_tint;
      out vec4 fragment_color;
      void main() { fragment_color = texture(sprite_texture, out_uv) * out_tint; }`);
    if (!fragment) {
      gl.deleteShader(vertex);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      rendererError(`unpolished-peas browser: WebGL sprite link failed: ${gl.getProgramInfoLog(program) ?? "unknown error"}`, "linkSpriteProgram");
      gl.deleteProgram(program);
      return null;
    }
    const buffer = gl.createBuffer();
    const sampler = gl.getUniformLocation(program, "sprite_texture");
    if (!buffer || sampler === null) {
      if (buffer) gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      return null;
    }
    const pipeline = {program, buffer, sampler};
    if (surfaceMode) {
      pipeline.rectangle = gl.getUniformLocation(program, "surface_rectangle");
      pipeline.sampling = gl.getUniformLocation(program, "surface_sampling");
      pipeline.height = gl.getUniformLocation(program, "surface_height");
      if (pipeline.rectangle === null || pipeline.sampling === null || pipeline.height === null) {
        gl.deleteBuffer(buffer); gl.deleteProgram(program); return null;
      }
      surfacePipeline = pipeline;
    } else spritePipeline = pipeline;
    return pipeline;
  }

  function ensureParticlePipeline() {
    if (!gl || contextLost) return null;
    if (particlePipeline) return particlePipeline;
    const vertex = compileShader(gl.VERTEX_SHADER, `#version 300 es
      layout(location = 0) in vec2 in_corner;
      layout(location = 1) in vec2 in_position;
      layout(location = 2) in float in_size;
      layout(location = 3) in vec4 in_color;
      uniform vec2 logical_size;
      out vec4 out_color;
      void main() {
        vec2 pixel = in_position + in_corner * in_size;
        vec2 normalized = vec2(pixel.x * 2.0 / logical_size.x - 1.0, 1.0 - pixel.y * 2.0 / logical_size.y);
        gl_Position = vec4(normalized, 0.0, 1.0);
        out_color = in_color;
      }`);
    if (!vertex) return null;
    const fragment = compileShader(gl.FRAGMENT_SHADER, `#version 300 es
      precision mediump float;
      in vec4 out_color;
      out vec4 fragment_color;
      void main() { fragment_color = out_color; }`);
    if (!fragment) {
      gl.deleteShader(vertex);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      rendererError(`unpolished-peas browser: WebGL particle link failed: ${gl.getProgramInfoLog(program) ?? "unknown error"}`, "linkParticleProgram");
      gl.deleteProgram(program);
      return null;
    }
    const baseBuffer = gl.createBuffer();
    const instanceBuffer = gl.createBuffer();
    if (!baseBuffer || !instanceBuffer) {
      if (baseBuffer) gl.deleteBuffer(baseBuffer);
      if (instanceBuffer) gl.deleteBuffer(instanceBuffer);
      gl.deleteProgram(program);
      return null;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, baseBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-.5, -.5, .5, -.5, .5, .5, -.5, -.5, .5, .5, -.5, .5]), gl.STATIC_DRAW);
    particlePipeline = {program, baseBuffer, instanceBuffer, logicalSize: gl.getUniformLocation(program, "logical_size")};
    return particlePipeline;
  }

  function bindDrawTarget() {
    const target = frameTargets[frameTargetIndex];
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null);
    gl.viewport(0, 0, logicalWidth, logicalHeight);
    return true;
  }

  function colorFloats(color) {
    return [
      (color & 0xff) / 255,
      ((color >>> 8) & 0xff) / 255,
      ((color >>> 16) & 0xff) / 255,
      ((color >>> 24) & 0xff) / 255,
    ];
  }

  function transformPoint(x, y) {
    if (!camera) return [x, y];
    const localX = x - camera.x;
    const localY = y - camera.y;
    const cos = Math.cos(camera.rotation);
    const sin = Math.sin(camera.rotation);
    return [camera.viewportX + camera.viewportWidth / 2 + (cos * localX + sin * localY) * camera.zoom, camera.viewportY + camera.viewportHeight / 2 + (-sin * localX + cos * localY) * camera.zoom];
  }

  function vertexFromCanvas(x, y, color) {
    return [x * 2 / logicalWidth - 1, 1 - y * 2 / logicalHeight, ...color];
  }

  function vertex(x, y, color) {
    return vertexFromCanvas(...transformPoint(x, y), color);
  }

  function quad(ax, ay, bx, by, cx, cy, dx, dy, color) {
    return [...vertex(ax, ay, color), ...vertex(bx, by, color), ...vertex(cx, cy, color), ...vertex(ax, ay, color), ...vertex(cx, cy, color), ...vertex(dx, dy, color)];
  }

  function quadFromCanvas(ax, ay, bx, by, cx, cy, dx, dy, color) {
    return [...vertexFromCanvas(ax, ay, color), ...vertexFromCanvas(bx, by, color), ...vertexFromCanvas(cx, cy, color), ...vertexFromCanvas(ax, ay, color), ...vertexFromCanvas(cx, cy, color), ...vertexFromCanvas(dx, dy, color)];
  }

  function applyRenderState() {
    if (clip) {
      const x = Math.max(0, Math.min(logicalWidth, clip.x));
      const y = Math.max(0, Math.min(logicalHeight, clip.y));
      const right = Math.max(x, Math.min(logicalWidth, clip.x + clip.width));
      const bottom = Math.max(y, Math.min(logicalHeight, clip.y + clip.height));
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x, logicalHeight - bottom, right - x, bottom - y);
    } else gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    if (blend === 0) gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  function drawVertices(vertices) {
    if (!gl) return Status.unavailable;
    if (contextLost || logicalWidth === 0 || logicalHeight === 0) return Status.rejected;
    const spriteStatus = flushSprites();
    if (spriteStatus !== Status.ok) return spriteStatus;
    if (!bindDrawTarget()) return Status.rejected;
    const pipeline = ensurePrimitivePipeline();
    if (!pipeline) return Status.rejected;
    gl.useProgram(pipeline.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, pipeline.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);
    applyRenderState();
    gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 6);
    return Status.ok;
  }

  function spriteVertex(x, y, u, v, color) {
    const point = transformPoint(x, y);
    return [point[0] * 2 / logicalWidth - 1, 1 - point[1] * 2 / logicalHeight, u, v, ...color];
  }

  function flushSprites() {
    if (webgpu) return webgpu.isLost() ? Status.rejected : Status.ok;
    if (!spriteBatch) return Status.ok;
    if (!gl) return Status.unavailable;
    if (contextLost) return Status.rejected;
    if (!bindDrawTarget()) return Status.rejected;
    const pipeline = ensureSpritePipeline(Boolean(spriteBatch.surface));
    if (!pipeline) return Status.rejected;
    gl.useProgram(pipeline.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, spriteBatch.texture.value);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, spriteBatch.sampling === 0 ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, spriteBatch.sampling === 0 ? gl.NEAREST : gl.LINEAR);
    gl.bindBuffer(gl.ARRAY_BUFFER, pipeline.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(spriteBatch.vertices), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    applyRenderState();
    gl.uniform1i(pipeline.sampler, 0);
    if (spriteBatch.surface) {
      const rect = spriteBatch.surface;
      gl.uniform4i(pipeline.rectangle, rect.x, rect.y, rect.width, rect.height);
      gl.uniform1i(pipeline.sampling, spriteBatch.sampling);
      gl.uniform1i(pipeline.height, logicalHeight);
    }
    gl.drawArrays(gl.TRIANGLES, 0, spriteBatch.vertices.length / 8);
    spriteBatch = null;
    return Status.ok;
  }

  function uploadTexturePixels(handle, width, height, pixels, sampling) {
    const texture = resources.get(handle);
    if (!texture || texture.kind !== ResourceKind.texture || width === 0 || height === 0 || pixels.byteLength !== width * height * 4 || sampling > 1) return Status.invalidArgument;
    if (webgpu) {
      if (contextLost) return Status.rejected;
      if (!webgpu.uploadTexture(handle, width, height, pixels, sampling)) return Status.rejected;
      texture.width = width;
      texture.height = height;
      texture.sampling = sampling;
      return Status.ok;
    }
    if (!gl) return Status.unavailable;
    if (contextLost) return Status.rejected;
    if (spriteBatch?.handle === handle) {
      const status = flushSprites();
      if (status !== Status.ok) return status;
    }
    gl.bindTexture(gl.TEXTURE_2D, texture.value);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, sampling === 0 ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, sampling === 0 ? gl.NEAREST : gl.LINEAR);
    if (texture.width === width && texture.height === height && texture.pixels?.byteLength === pixels.byteLength) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      texture.pixels.set(pixels);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      texture.pixels = pixels.slice();
    }
    texture.width = width;
    texture.height = height;
    texture.sampling = sampling;
    return Status.ok;
  }

  function uploadTexture(handle, width, height, source, byteLength, sampling) {
    const pixels = wasmBytes(source, byteLength);
    if (!pixels || pixels.byteLength !== width * height * 4) return Status.invalidArgument;
    return uploadTexturePixels(handle, width, height, pixels, sampling);
  }

  function uploadCanvas(width, height, source, byteLength) {
    const pixels = wasmBytes(source, byteLength);
    if (!pixels || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || pixels.byteLength !== width * height * 4) return Status.invalidArgument;
    if (!resources.get(canvasTexture)) canvasTexture = createResource(ResourceKind.texture, byteLength, true);
    if (canvasTexture === 0) return Status.unavailable;
    let status = clear(0);
    if (status !== Status.ok) return status;
    status = uploadTexturePixels(canvasTexture, width, height, pixels, 0);
    if (status !== Status.ok) return status;
    status = drawSprite(canvasTexture, 0, 0, width, height, 0, 0, logicalWidth, logicalHeight, 0xffffffff, 0);
    if (status !== Status.ok) return status;
    return Status.ok;
  }

  function drawParticles(source, count, particleBlend) {
    if (!Number.isInteger(count) || count < 0 || count > maxParticleInstances || !Number.isInteger(particleBlend) || particleBlend < 0 || particleBlend > 1) return Status.invalidArgument;
    const bytes = wasmBytes(source, count * 7 * 4);
    if (!bytes) return Status.invalidArgument;
    const instances = new Float32Array(bytes.buffer, bytes.byteOffset, count * 7);
    if (webgpu) return webgpu.drawParticles(instances, particleBlend) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.rejected;
    if (contextLost) return Status.rejected;
    if (!gl) return Status.unavailable;
    const spriteStatus = flushSprites();
    if (spriteStatus !== Status.ok) return spriteStatus;
    const pipeline = ensureParticlePipeline();
    if (!pipeline || logicalWidth === 0 || logicalHeight === 0) return Status.unavailable;
    if (!bindDrawTarget()) return Status.rejected;
    gl.useProgram(pipeline.program);
    gl.uniform2f(pipeline.logicalSize, logicalWidth, logicalHeight);
    gl.bindBuffer(gl.ARRAY_BUFFER, pipeline.baseBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
    gl.vertexAttribDivisor(0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, pipeline.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, instances, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 28, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 28, 8);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 28, 12);
    gl.vertexAttribDivisor(3, 1);
    const previousBlend = blend;
    blend = particleBlend;
    applyRenderState();
    blend = previousBlend;
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
    gl.vertexAttribDivisor(1, 0);
    gl.vertexAttribDivisor(2, 0);
    gl.vertexAttribDivisor(3, 0);
    return Status.ok;
  }

  function wasmText(pointer, byteLength) {
    const bytes = wasmBytes(pointer, byteLength);
    if (!bytes || bytes.byteLength === 0) return null;
    try {
      return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    } catch {
      return null;
    }
  }

  function validMaterialBindingName(name) {
    return typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name);
  }

  function materialBegin(id, revision, kind, vertexGlslPointer, vertexGlslLength, fragmentGlslPointer, fragmentGlslLength, vertexWgslPointer, vertexWgslLength, fragmentWgslPointer, fragmentWgslLength) {
    if (!Number.isInteger(id) || !Number.isInteger(revision) || !Number.isInteger(kind) || id === 0 || revision === 0 || (kind !== 0 && kind !== 1) || pendingMaterial) return Status.invalidArgument;
    const vertexGlsl = wasmText(vertexGlslPointer, vertexGlslLength);
    const fragmentGlsl = wasmText(fragmentGlslPointer, fragmentGlslLength);
    const vertexWgsl = wasmText(vertexWgslPointer, vertexWgslLength);
    const fragmentWgsl = wasmText(fragmentWgslPointer, fragmentWgslLength);
    if (!vertexGlsl || !fragmentGlsl || !vertexWgsl || !fragmentWgsl) return Status.invalidArgument;
    const material = {id, revision, kind, vertexGlsl, fragmentGlsl, vertexWgsl, fragmentWgsl, bindings: []};
    if (kind === 1) material.bindings.push({name: "source", kind: "texture", texture: frameTargets[frameTargetIndex]?.texture ?? null});
    pendingMaterial = material;
    return Status.ok;
  }

  function ensureMaterialTexture(pointer, width, height, pixels) {
    if (!gl || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || !(pixels instanceof Uint8Array) || pixels.byteLength !== width * height * 4) return null;
    const key = `${pointer}:${width}:${height}`;
    let texture = materialTextures.get(key);
    if (!texture) {
      const value = gl.createTexture();
      if (!value) return null;
      texture = {value, width, height};
      materialTextures.set(key, texture);
      gl.bindTexture(gl.TEXTURE_2D, value);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
    return texture.value;
  }

  function materialBindTexture(namePointer, nameLength, width, height, pixelsPointer, pixelsLength) {
    if (!pendingMaterial) return Status.invalidArgument;
    const name = wasmText(namePointer, nameLength);
    const pixels = wasmBytes(pixelsPointer, pixelsLength);
    if (!validMaterialBindingName(name) || pendingMaterial.bindings.some((binding) => binding.name === name) || (name === "source" && pendingMaterial.kind !== 0) || !pixels || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || pixels.byteLength !== width * height * 4) return Status.invalidArgument;
    if (webgpu) {
      pendingMaterial.bindings.push({name, kind: "texture", pixels: pixels.slice(), width, height, key: `${pixelsPointer}:${width}:${height}`});
      return Status.ok;
    }
    if (!gl || contextLost) return Status.unavailable;
    const texture = ensureMaterialTexture(pixelsPointer, width, height, pixels);
    if (!texture) return Status.rejected;
    pendingMaterial.bindings.push({name, kind: "texture", texture});
    return Status.ok;
  }

  function materialBindUniform(namePointer, nameLength, source, byteLength) {
    if (!pendingMaterial || pendingMaterial.bindings.some((binding) => binding.name === wasmText(namePointer, nameLength))) return Status.invalidArgument;
    const name = wasmText(namePointer, nameLength);
    const bytes = wasmBytes(source, byteLength);
    if (!validMaterialBindingName(name) || name === "source" || !bytes || bytes.byteLength === 0 || bytes.byteLength % 16 !== 0) return Status.invalidArgument;
    if (webgpu) {
      pendingMaterial.bindings.push({name, kind: "uniform", bytes: bytes.slice()});
      return Status.ok;
    }
    pendingMaterial.bindings.push({name, kind: "uniform", bytes: bytes.slice()});
    return Status.ok;
  }

  function linkMaterialProgram(vertexSource, fragmentSource) {
    const vertex = compileShader(gl.VERTEX_SHADER, vertexSource);
    if (!vertex) return null;
    const fragment = compileShader(gl.FRAGMENT_SHADER, fragmentSource);
    if (!fragment) {
      gl.deleteShader(vertex);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      return null;
    }
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      rendererError(`unpolished-peas browser: material program link failed: ${gl.getProgramInfoLog(program) ?? "unknown error"}`, "linkMaterialProgram");
      gl.deleteProgram(program);
      return null;
    }
    const buffer = gl.createBuffer();
    if (!buffer) {
      gl.deleteProgram(program);
      return null;
    }
    return {program, buffer, uniformBuffers: new Map()};
  }

  function materialPipeline(material) {
    const key = `${material.id}:${material.revision}`;
    const cached = materialPipelines.get(key);
    if (cached) return cached;
    const pipeline = linkMaterialProgram(material.vertexGlsl, material.fragmentGlsl);
    if (!pipeline) return null;
    materialPipelines.set(key, pipeline);
    return pipeline;
  }

  function bindMaterialResources(pipeline, bindings) {
    let textureIndex = 0;
    let uniformIndex = 0;
    for (const binding of bindings) {
      if (binding.kind === "texture") {
        if (!binding.texture) return false;
        const location = gl.getUniformLocation(pipeline.program, binding.name);
        gl.activeTexture(gl.TEXTURE0 + textureIndex);
        gl.bindTexture(gl.TEXTURE_2D, binding.texture);
        if (location !== null) gl.uniform1i(location, textureIndex);
        textureIndex += 1;
        continue;
      }
      if (!gl.getUniformBlockIndex || !gl.uniformBlockBinding || !gl.bindBufferBase) return false;
      const blockIndex = gl.getUniformBlockIndex(pipeline.program, binding.name);
      if (blockIndex === undefined || blockIndex === null || blockIndex === gl.INVALID_INDEX || blockIndex === 0xffffffff) return false;
      let buffer = pipeline.uniformBuffers.get(binding.name);
      if (!buffer) {
        buffer = gl.createBuffer();
        if (!buffer) return false;
        pipeline.uniformBuffers.set(binding.name, buffer);
      }
      gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
      gl.bufferData(gl.UNIFORM_BUFFER, binding.bytes, gl.DYNAMIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, uniformIndex, buffer);
      gl.uniformBlockBinding(pipeline.program, blockIndex, uniformIndex);
      uniformIndex += 1;
    }
    return true;
  }

  function materialDraw(x, y, width, height, tint) {
    const material = pendingMaterial;
    pendingMaterial = null;
    if (!material || ![x, y, width, height, tint].every(Number.isInteger) || width <= 0 || height <= 0) return Status.invalidArgument;
    if (webgpu) return webgpu.materialDraw(material, x, y, width, height, tint) ? Status.ok : Status.rejected;
    if (!gl || contextLost || logicalWidth === 0 || logicalHeight === 0) return Status.unavailable;
    const spriteStatus = flushSprites();
    if (spriteStatus !== Status.ok) return spriteStatus;
    const pipeline = materialPipeline(material);
    if (!pipeline) return Status.rejected;
    let targetIndex = frameTargetIndex;
    if (material.kind === 1) targetIndex = 1 - frameTargetIndex;
    const target = frameTargets[targetIndex];
    if (!target) return Status.rejected;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, logicalWidth, logicalHeight);
    gl.useProgram(pipeline.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, pipeline.buffer);
    const rgba = colorFloats(tint);
    // Framebuffer textures use bottom-left UVs; uploaded images use top-left.
    const vertices = material.kind === 1
      ? [-1, 1, 0, 1, ...rgba, 1, 1, 1, 1, ...rgba, 1, -1, 1, 0, ...rgba, -1, 1, 0, 1, ...rgba, 1, -1, 1, 0, ...rgba, -1, -1, 0, 0, ...rgba]
      : [...spriteVertex(x, y, 0, 0, rgba), ...spriteVertex(x + width, y, 1, 0, rgba), ...spriteVertex(x + width, y + height, 1, 1, rgba), ...spriteVertex(x, y, 0, 0, rgba), ...spriteVertex(x + width, y + height, 1, 1, rgba), ...spriteVertex(x, y + height, 0, 1, rgba)];
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    if (!bindMaterialResources(pipeline, material.bindings)) return Status.rejected;
    if (material.kind === 1) {
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
    } else applyRenderState();
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    if (material.kind === 1) frameTargetIndex = targetIndex;
    return Status.ok;
  }

  function drawSprite(handle, sourceX, sourceY, sourceWidth, sourceHeight, x, y, width, height, color, sampling) {
    const texture = resources.get(handle);
    if (!texture || texture.kind !== ResourceKind.texture || !texture.width || !texture.height || sourceWidth === 0 || sourceHeight === 0 || width <= 0 || height <= 0 || sourceX > texture.width - sourceWidth || sourceY > texture.height - sourceHeight || sampling > 1) return Status.invalidArgument;
    if (webgpu) return webgpu.drawSprite(handle, sourceX, sourceY, sourceWidth, sourceHeight, x, y, width, height, color, sampling) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.rejected;
    if (!gl) return Status.unavailable;
    if (contextLost) return Status.rejected;
    if (spriteBatch && (spriteBatch.handle !== handle || spriteBatch.sampling !== sampling)) {
      const status = flushSprites();
      if (status !== Status.ok) return status;
    }
    spriteBatch ??= {handle, texture, sampling, vertices: []};
    const u0 = sourceX / texture.width;
    const v0 = sourceY / texture.height;
    const u1 = (sourceX + sourceWidth) / texture.width;
    const v1 = (sourceY + sourceHeight) / texture.height;
    const rgba = colorFloats(color);
    spriteBatch.vertices.push(
      ...spriteVertex(x, y, u0, v0, rgba), ...spriteVertex(x + width, y, u1, v0, rgba), ...spriteVertex(x + width, y + height, u1, v1, rgba),
      ...spriteVertex(x, y, u0, v0, rgba), ...spriteVertex(x + width, y + height, u1, v1, rgba), ...spriteVertex(x, y + height, u0, v1, rgba),
    );
    return Status.ok;
  }

  function drawSurface(handle, x, y, width, height, color, sampling) {
    if (webgpu) return Status.unavailable;
    if (![x, y, width, height, sampling].every(Number.isInteger) || width <= 0 || height <= 0 || width > 65535 || height > 65535 || sampling < 0 || sampling > 1) return Status.invalidArgument;
    const texture = resources.get(handle);
    if (!texture?.width || !texture?.height || texture.width > 4096 || texture.height > 4096) return Status.invalidArgument;
    const flushed = flushSprites();
    if (flushed !== Status.ok) return flushed;
    const status = drawSprite(handle, 0, 0, texture.width, texture.height, x, y, width, height, color, sampling);
    if (status !== Status.ok) return status;
    spriteBatch.surface = {x, y, width, height};
    return flushSprites();
  }

  function ensureDebugFontTexture() {
    if (!debugFont) return null;
    const current = resources.get(debugFontTexture);
    if (current) return current;
    const handle = createResource(ResourceKind.texture, 0, true);
    if (handle === 0 || uploadTexturePixels(handle, debugFont.width, debugFont.height, debugFont.pixels, 0) !== Status.ok) return null;
    debugFontTexture = handle;
    return resources.get(handle);
  }

  function drawText(source, byteLength, x, y, color) {
    const bytes = wasmBytes(source, byteLength);
    if (!bytes) return Status.invalidArgument;
    const texture = ensureDebugFontTexture();
    if (!texture || !debugFont) return Status.unavailable;
    let status = Status.ok;
    forEachDebugFontGlyph(debugFont, bytes, x, y, (glyph, glyphX, glyphY) => {
      if (status === Status.ok) status = drawSprite(debugFontTexture, glyph.x, glyph.y, debugFont.glyphWidth, debugFont.glyphHeight, glyphX, glyphY, debugFont.glyphWidth, debugFont.glyphHeight, color, 0);
    });
    return status;
  }

  function clear(color) {
    if (webgpu) return webgpu.clear(color) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.unavailable;
    if (!gl) return Status.unavailable;
    if (contextLost) return Status.rejected;
    spriteBatch = null;
    if (!bindDrawTarget()) return Status.rejected;
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(...colorFloats(color));
    gl.clear(gl.COLOR_BUFFER_BIT);
    return Status.ok;
  }

  function drawRect(x, y, width, height, color) {
    if (webgpu) return webgpu.drawRect(x, y, width, height, color) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.unavailable;
    if (width <= 0 || height <= 0) return Status.ok;
    return drawVertices(quad(x, y, x + width, y, x + width, y + height, x, y + height, colorFloats(color)));
  }

  function drawLine(x0, y0, x1, y1, color) {
    const from = transformPoint(x0, y0);
    const to = transformPoint(x1, y1);
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const length = Math.hypot(dx, dy);
    if (length === 0) return drawVertices(quadFromCanvas(from[0] - 0.5, from[1] - 0.5, from[0] + 0.5, from[1] - 0.5, from[0] + 0.5, from[1] + 0.5, from[0] - 0.5, from[1] + 0.5, colorFloats(color)));
    const offsetX = -dy / length * 0.5;
    const offsetY = dx / length * 0.5;
    return drawVertices(quadFromCanvas(from[0] + offsetX, from[1] + offsetY, to[0] + offsetX, to[1] + offsetY, to[0] - offsetX, to[1] - offsetY, from[0] - offsetX, from[1] - offsetY, colorFloats(color)));
  }

  function drawCircle(x, y, radius, color) {
    if (radius <= 0) return Status.ok;
    const rgba = colorFloats(color);
    const vertices = [];
    for (let index = 0; index < 32; index += 1) {
      const a = index * Math.PI * 2 / 32;
      const b = (index + 1) * Math.PI * 2 / 32;
      vertices.push(...vertex(x, y, rgba), ...vertex(x + Math.cos(a) * radius, y + Math.sin(a) * radius, rgba), ...vertex(x + Math.cos(b) * radius, y + Math.sin(b) * radius, rgba));
    }
    return drawVertices(vertices);
  }

  function drawTriangle(ax, ay, bx, by, cx, cy, color) {
    const rgba = colorFloats(color);
    return drawVertices([...vertex(ax, ay, rgba), ...vertex(bx, by, rgba), ...vertex(cx, cy, rgba)]);
  }

  function present(mode) {
    if (webgpu) {
      if (mode !== 0) return Status.unavailable;
      return webgpu.present() ? Status.ok : webgpu.isLost() ? Status.rejected : Status.unavailable;
    }
    if (!gl) return Status.unavailable;
    if (contextLost || mode > 2 || clipStack.length !== 0 || blendStack.length !== 0) return Status.rejected;
    const status = flushSprites();
    if (status !== Status.ok) return status;
    const source = frameTargets[frameTargetIndex];
    if (!source) return Status.rejected;
    presentationMode = mode;
    const destination = presentationDestination(mode, logicalWidth, logicalHeight, canvas.width, canvas.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(destination.x, canvas.height - destination.y - destination.height, destination.width, destination.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    const pipeline = ensureSpritePipeline();
    if (!pipeline) return Status.rejected;
    gl.useProgram(pipeline.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.bindBuffer(gl.ARRAY_BUFFER, pipeline.buffer);
    // The final composed frame is a framebuffer texture, so its top row is v=1.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
      1, -1, 1, 0, 1, 1, 1, 1, -1, 1, 0, 1, 1, 1, 1, 1,
      1, -1, 1, 0, 1, 1, 1, 1, -1, -1, 0, 0, 1, 1, 1, 1,
    ]), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.uniform1i(pipeline.sampler, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.flush();
    return Status.ok;
  }

  function captureSafariScreenshot() {
    if (!gl) return canvas?.toDataURL?.("image/png");
    if (gl.isContextLost()) return null;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const stride = width * 4;
    if (width <= 0 || height <= 0 || stride * height > 64 * 1024 * 1024) return null;
    const output = documentRef?.createElement?.("canvas");
    if (!output) return null;
    output.width = width;
    output.height = height;
    const context = output.getContext("2d");
    if (!context) return null;
    // Safari can lose its WebGL context when encoding the WebGL canvas itself.
    const pixels = new Uint8Array(stride * height);
    const previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    try {
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
    }
    if (gl.isContextLost()) return null;
    const image = context.createImageData(width, height);
    for (let row = 0; row < height; row += 1) {
      image.data.set(pixels.subarray(row * stride, (row + 1) * stride), (height - 1 - row) * stride);
    }
    context.putImageData(image, 0, 0);
    return output.toDataURL("image/png");
  }

  function pushClip(x, y, width, height) {
    if (webgpu) return webgpu.pushClip(x, y, width, height) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.invalidArgument;
    if (width < 0 || height < 0) return Status.invalidArgument;
    const status = flushSprites();
    if (status !== Status.ok) return status;
    clipStack.push(clip);
    if (!clip) clip = {x, y, width, height};
    else {
      const left = Math.max(clip.x, x);
      const top = Math.max(clip.y, y);
      const right = Math.min(clip.x + clip.width, x + width);
      const bottom = Math.min(clip.y + clip.height, y + height);
      clip = {x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top)};
    }
    return Status.ok;
  }

  function popClip() {
    if (webgpu) return webgpu.popClip() ? Status.ok : webgpu.isLost() ? Status.rejected : Status.rejected;
    if (clipStack.length === 0) return Status.rejected;
    const status = flushSprites();
    if (status !== Status.ok) return status;
    clip = clipStack.pop();
    return Status.ok;
  }

  function pushBlend(mode) {
    if (webgpu) return webgpu.pushBlend(mode) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.invalidArgument;
    if (mode > 1) return Status.invalidArgument;
    const status = flushSprites();
    if (status !== Status.ok) return status;
    blendStack.push(blend);
    blend = mode;
    return Status.ok;
  }

  function popBlend() {
    if (webgpu) return webgpu.popBlend() ? Status.ok : webgpu.isLost() ? Status.rejected : Status.rejected;
    if (blendStack.length === 0) return Status.rejected;
    const status = flushSprites();
    if (status !== Status.ok) return status;
    blend = blendStack.pop();
    return Status.ok;
  }

  function setCamera(enabled, x, y, zoom, rotation, viewportX, viewportY, viewportWidth, viewportHeight) {
    if (webgpu) return webgpu.setCamera(enabled, x, y, zoom, rotation, viewportX, viewportY, viewportWidth, viewportHeight) ? Status.ok : webgpu.isLost() ? Status.rejected : Status.invalidArgument;
    if (enabled === 0) {
      camera = null;
      return Status.ok;
    }
    if (enabled !== 1 || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom) || !Number.isFinite(rotation) || !Number.isFinite(viewportX) || !Number.isFinite(viewportY) || !Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) || zoom <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return Status.invalidArgument;
    const status = flushSprites();
    if (status !== Status.ok) return status;
    camera = {x, y, zoom, rotation, viewportX, viewportY, viewportWidth, viewportHeight};
    return Status.ok;
  }

  function presentationDestination(mode, canvasWidth, canvasHeight, framebufferWidth, framebufferHeight) {
    if (canvasWidth <= 0 || canvasHeight <= 0 || framebufferWidth <= 0 || framebufferHeight <= 0) return {x: 0, y: 0, width: 0, height: 0};
    if (mode === 0) return {x: 0, y: 0, width: framebufferWidth, height: framebufferHeight};
    let scale = Math.min(framebufferWidth / canvasWidth, framebufferHeight / canvasHeight);
    if (mode === 2 && scale >= 1) scale = Math.floor(scale);
    const width = canvasWidth * scale;
    const height = canvasHeight * scale;
    return {x: (framebufferWidth - width) / 2, y: (framebufferHeight - height) / 2, width, height};
  }

  function framebufferToCanvas(x, y, framebufferWidth, framebufferHeight, mode = presentationMode) {
    const destination = presentationDestination(mode, logicalWidth, logicalHeight, framebufferWidth, framebufferHeight);
    if (destination.width <= 0 || destination.height <= 0 || x < destination.x || y < destination.y || x >= destination.x + destination.width || y >= destination.y + destination.height) return null;
    return {x: (x - destination.x) * logicalWidth / destination.width, y: (y - destination.y) * logicalHeight / destination.height};
  }

  function createContext(width, height) {
    if (!canvas || width === 0 || height === 0) return Status.invalidArgument;
    if (contextLost) return Status.rejected;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    logicalWidth = width;
    logicalHeight = height;
    if (webgpu) {
      if (!webgpu.resize(width, height)) {
        lifecyclePhase = webgpu.isLost() ? "device_lost" : "configuration_failed";
        return webgpu.isLost() ? Status.rejected : Status.unavailable;
      }
      lifecyclePhase = "active";
      return Status.ok;
    }
    gl ??= canvas.getContext("webgl2", {alpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false});
    if (!gl) return Status.unavailable;
    if (gl.isContextLost?.()) {
      contextLost = true;
      needsResourceRecovery = true;
      invalidateResourceValues();
      releasePrimitivePipeline(false);
      releaseSpritePipeline(false);
      releaseParticlePipeline(false);
      releaseMaterialPipelines(false);
      releaseMaterialTextures(false);
      releaseFrameTargets(false);
      lifecyclePhase = "context_lost";
      return Status.rejected;
    }
    if (needsResourceRecovery) {
      if (!restoreResources()) {
        invalidateResourceValues();
        lifecyclePhase = "recovery_failed";
        return Status.rejected;
      }
      needsResourceRecovery = false;
      recoveryCount += 1;
      lifecyclePhase = "recovered";
    } else lifecyclePhase = "active";
    if (!createFrameTargets()) {
      lifecyclePhase = "configuration_failed";
      return Status.rejected;
    }
    return Status.ok;
  }

  async function initializeWebGpu(width, height) {
    if (!canvas || gl || webgpu || width === 0 || height === 0) return null;
    const backend = await createWebGpuBackend({
      canvas,
      navigator: navigatorRef,
      onDeviceLost: () => {
        contextLost = true;
        lifecycleGeneration += 1;
        lifecyclePhase = "device_lost";
        note("err", "render", "WebGPU device lost");
        artifacts.failure("render", "device_lost", "WebGPU device lifecycle");
        cancelScheduledFrames();
        webgpuDeviceLossHandler?.();
      },
    });
    if (!backend.resize(width, height)) {
      backend.destroy();
      return null;
    }
    logicalWidth = width;
    logicalHeight = height;
    webgpu = backend;
    lifecyclePhase = "active";
    return backend.diagnostic();
  }

  function createResourceValue(kind, byteLength) {
    let value = null;
    switch (kind) {
      case ResourceKind.buffer:
        value = gl.createBuffer();
        if (value) {
          gl.bindBuffer(gl.ARRAY_BUFFER, value);
          gl.bufferData(gl.ARRAY_BUFFER, byteLength, gl.DYNAMIC_DRAW);
        }
        break;
      case ResourceKind.texture:
        value = gl.createTexture();
        if (value) {
          gl.bindTexture(gl.TEXTURE_2D, value);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        break;
      case ResourceKind.program:
        value = gl.createProgram();
        break;
      case ResourceKind.framebuffer:
        value = gl.createFramebuffer();
        break;
    }
    return value;
  }

  function createResource(kind, byteLength, internal = false) {
    if (webgpu) {
      if (contextLost || kind !== ResourceKind.texture || !Number.isInteger(byteLength) || byteLength < 0) return 0;
      const handle = nextHandle;
      nextHandle += 1;
      resources.set(handle, {kind, value: null, byteLength, internal});
      return handle;
    }
    if (!gl || contextLost || !Number.isInteger(byteLength) || byteLength < 0) return 0;
    const value = createResourceValue(kind, byteLength);
    if (!value) return 0;
    const handle = nextHandle;
    nextHandle += 1;
    resources.set(handle, {kind, value, byteLength, internal});
    return handle;
  }

  function onContextLost(event) {
    event.preventDefault();
    contextLost = true;
    needsResourceRecovery = true;
    lifecycleGeneration += 1;
    lifecyclePhase = "context_lost";
    note("warn", "render", "WebGL context lost");
    cancelScheduledFrames();
    invalidateResourceValues();
    releasePrimitivePipeline(false);
    releaseSpritePipeline(false);
    releaseParticlePipeline(false);
    releaseMaterialPipelines(false);
    releaseMaterialTextures(false);
    releaseFrameTargets(false);
    spriteBatch = null;
  }

  function onContextRestored() {
    note("info", "render", "WebGL context restoration requested");
    contextLost = false;
    gl = null;
    lifecyclePhase = "restoring";
    if (logicalWidth === 0 || logicalHeight === 0 || createContext(logicalWidth, logicalHeight) !== Status.ok) return;
    runtime?.up_browser_resize?.(logicalWidth, logicalHeight);
    scheduleFrame();
  }

  function onVisibilityChange() {
    runtime?.up_browser_set_paused?.(documentRef?.visibilityState === "hidden" ? 1 : 0);
  }

  canvas?.addEventListener("webglcontextlost", onContextLost);
  canvas?.addEventListener("webglcontextrestored", onContextRestored);
  documentRef?.addEventListener?.("visibilitychange", onVisibilityChange);

  const env = {
    up_host_schedule_frame: scheduleFrame,
    up_host_cancel_frame: cancelScheduledFrame,
    up_host_gl_context_create: createContext,
    up_host_gl_context_destroy: () => {
      cancelScheduledFrames();
      webgpu?.destroy();
      webgpu = null;
      removeAllResources(!contextLost);
      debugFontTexture = 0;
      canvasTexture = 0;
      releasePrimitivePipeline(!contextLost);
      releaseSpritePipeline(!contextLost);
      releaseParticlePipeline(!contextLost);
      releaseMaterialPipelines(!contextLost);
      releaseMaterialTextures(!contextLost);
      releaseFrameTargets(!contextLost);
      spriteBatch = null;
      lifecyclePhase = "destroyed";
      note("info", "engine", "browser renderer shutdown");
      gl = null;
    },
    up_host_gl_resource_create: createResource,
    up_host_gl_resource_destroy: (kind, handle) => {
      const resource = resources.get(handle);
      if (!resource || resource.internal || resource.kind !== kind) return;
      if (webgpu) {
        webgpu.destroyTexture(handle);
        resources.delete(handle);
        return;
      }
      if (spriteBatch?.handle === handle) flushSprites();
      removeResource(handle, true);
    },
    up_host_gl_context_lost: () => Number(contextLost || webgpu?.isLost() || gl?.isContextLost?.()),
    up_host_gl_clear: clear,
    up_host_gl_draw_rect: drawRect,
    up_host_gl_draw_line: drawLine,
    up_host_gl_draw_circle: drawCircle,
    up_host_gl_draw_triangle: drawTriangle,
    up_host_gl_present: present,
    up_host_gl_texture_upload: uploadTexture,
    up_host_gl_canvas_upload: uploadCanvas,
    up_host_gl_draw_particles: drawParticles,
    up_host_gl_material_begin: materialBegin,
    up_host_gl_material_bind_texture: materialBindTexture,
    up_host_gl_material_bind_uniform: materialBindUniform,
    up_host_gl_material_draw: materialDraw,
    up_host_gl_draw_sprite: drawSprite,
    up_host_gl_surface_draw: drawSurface,
    up_host_gl_flush_sprites: flushSprites,
    up_host_gl_draw_text: drawText,
    up_host_gl_push_clip: pushClip,
    up_host_gl_pop_clip: popClip,
    up_host_gl_push_blend: pushBlend,
    up_host_gl_pop_blend: popBlend,
    up_host_gl_set_camera: setCamera,
    up_host_input_poll: input.poll,
    up_host_input_read: (destination, capacity) => input.read(destination, capacity, memory),
    up_host_audio_state: audio.state,
    up_host_audio_submit: (source, byteLength) => audio.submit(memory, source, byteLength),
    up_host_storage_read: (key, keyLength, destination, capacity) => storage.read(memory, key, keyLength, destination, capacity),
    up_host_storage_write: (key, keyLength, source, byteLength) => storage.write(memory, key, keyLength, source, byteLength),
    up_host_storage_remove: (key, keyLength) => storage.remove(memory, key, keyLength),
    up_host_diagnostic_emit: (source, byteLength) => { artifacts.emit(memory, source, byteLength); },
    up_host_teardown: () => {
      cancelScheduledFrames();
      webgpu?.destroy();
      webgpu = null;
      removeAllResources(!contextLost);
      debugFontTexture = 0;
      canvasTexture = 0;
      releasePrimitivePipeline(!contextLost);
      releaseSpritePipeline(!contextLost);
      releaseParticlePipeline(!contextLost);
      releaseMaterialPipelines(!contextLost);
      releaseMaterialTextures(!contextLost);
      releaseFrameTargets(!contextLost);
      spriteBatch = null;
      canvas?.removeEventListener("webglcontextlost", onContextLost);
      canvas?.removeEventListener("webglcontextrestored", onContextRestored);
      documentRef?.removeEventListener?.("visibilitychange", onVisibilityChange);
      input.teardown();
      audio.teardown();
      lifecyclePhase = "destroyed";
      runtime = null;
      gl = null;
    },
  };

  return {
    abiVersion: AbiVersion,
    imports: {env: {...env, memory}},
    memory,
    resourceCount: () => [...resources.values()].filter((resource) => !resource.internal).length,
    context: () => gl,
    initializeWebGpu,
    async loadDebugFontFixture(url) {
      try {
        const response = await fetchImpl?.(url);
        if (!response?.ok) throw new Error(debugFontAssetDiagnostic);
        debugFont = createDebugFont(await response.json());
        note("info", "assets", "debug font loaded");
        return true;
      } catch {
        artifacts.failure("assets", debugFontAssetDiagnostic, "loadDebugFontFixture");
        throw new Error(debugFontAssetDiagnostic);
      }
    },
    async loadStableImageAsset(url) {
      try {
        const response = await fetchImpl?.(url);
        if (!response?.ok) throw new Error(stableImageAssetDiagnostic);
        return await decodeStableImage(new Uint8Array(await response.arrayBuffer()));
      } catch (error) {
        if (error?.code === stableImageAssetDiagnostic) throw error;
        throw new Error(stableImageAssetDiagnostic);
      }
    },
    async loadStableAudioAsset(url) {
      try {
        const response = await fetchImpl?.(url);
        if (!response?.ok) throw new Error(stableAudioAssetDiagnostic);
        return audio.loadSound(new Uint8Array(await response.arrayBuffer()));
      } catch (error) {
        if (error?.code === stableAudioAssetDiagnostic) throw error;
        throw new Error(stableAudioAssetDiagnostic);
      }
    },
    onWebGpuDeviceLost: (handler) => { webgpuDeviceLossHandler = typeof handler === "function" ? handler : null; },
    webgpu: () => webgpu?.diagnostic() ?? null,
    attachRuntime: (exports) => {
      if (!exports || typeof exports.up_browser_frame !== "function") return false;
      runtime = exports;
      note("info", "engine", "Wasm runtime attached");
      onVisibilityChange();
      return true;
    },
    lifecycle: () => ({phase: lifecyclePhase, generation: lifecycleGeneration, recoveries: recoveryCount, scheduledFrames: scheduledFrames.size}),
    input: () => input.snapshot(),
    setActionBindings: input.setActions,
    actionValues: input.actionValues,
    activateAudio: audio.activate,
    audio: audio.diagnostic,
    storage: storage.diagnostic,
    storageKey: storage.key,
    captureFrame: () => {
      // WebGL's default drawing buffer may be discarded after compositing.
      // Present the retained framebuffer and read it back in the same task.
      if (gl && present(presentationMode) !== Status.ok) return null;
      return artifacts.captureFrame();
    },
    recordTrace: artifacts.recordTrace,
    recordCommand: artifacts.recordCommand,
    setRendererDiagnostic: (value) => {
      const result = artifacts.setRendererDiagnostic(value);
      if (artifacts.logEnabled) note("info", "render", "renderer selection", {requested: value?.requested_renderer ?? "none", selected: value?.selected_renderer ?? "none", status: value?.context_status ?? "unknown"});
      return result;
    },
    recordFailure: artifacts.failure,
    artifacts: artifacts.snapshot,
    framebufferToCanvas,
    diagnostic: (message) => {
      if (!note("err", "diagnostics", message)) logger?.error?.(`unpolished-peas browser: ${message}`);
    },
  };
}
