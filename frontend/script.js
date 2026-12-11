(() => {
  "use strict";

  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* =========================================================
     1. ASSETS (all loaded with anonymous crossOrigin)
     ========================================================= */
  const ASSETS = {
    sky: "https://images.higgs.ai/?default=1&output=webp&url=https%3A%2F%2Fd8j0ntlcm91z4.cloudfront.net%2Fuser_38xzZboKViGWJOttwIXH07lWA1P%2Fhf_20261130_093712_934889a1-5507-486a-85e0-31c87bb725b2.png&w=2400&q=88",
    painting:
      "https://images.higgs.ai/?default=1&output=webp&url=https%3A%2F%2Fd8j0ntlcm91z4.cloudfront.net%2Fuser_38xzZboKViGWJOttwIXH07lWA1P%2Fhf_20261130_093759_e422d95f-ccf0-42a4-ad64-da55c989689a.png&w=2400&q=88",
    hand: "https://images.higgs.ai/?default=1&output=webp&url=https%3A%2F%2Fd8j0ntlcm91z4.cloudfront.net%2Fuser_38xzZboKViGWJOttwIXH07lWA1P%2Fhf_20261130_094238_0cb8b41c-6868-49d6-b48c-0012d95b2932.png&w=900&q=90",
    night:
      "https://images.higgs.ai/?default=1&output=webp&url=https%3A%2F%2Fd8j0ntlcm91z4.cloudfront.net%2Fuser_38xzZboKViGWJOttwIXH07lWA1P%2Fhf_20261130_094037_b5fcf34f-3245-4e3e-9e1d-9d2a2d441bf9.png&w=2400&q=88",
  };

  /* =========================================================
     2. WEBGL TORN-PAPER SHADER ENGINE (Hero & Night Band)
     ========================================================= */
  const VERT_SRC = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  const FRAG_SRC = `
    precision highp float;

    varying vec2 vUv;

    uniform sampler2D uSky;
    uniform sampler2D uUnder;
    uniform sampler2D uHand;

    uniform float uTime;
    uniform float uAspect;
    uniform float uSkyAspect;
    uniform float uUnderAspect;
    uniform float uOpen;
    uniform int uMode; // 0 = hero (hole + hand), 1 = night band (vertical split)
    uniform vec2 uPointer; // aspect-corrected pointer pos
    uniform vec2 uPointerNorm; // -1..1 normalized pointer
    uniform float uPointerActive;
    uniform vec4 uTears[18]; // xy = pos, z = current radius, w = active

    float hash(vec2 p) {
      p = fract(p * vec2(123.34, 456.21));
      p += dot(p, p + 45.32);
      return fract(p.x * p.y);
    }

    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash(i);
      float b = hash(i + vec2(1.0, 0.0));
      float c = hash(i + vec2(0.0, 1.0));
      float d = hash(i + vec2(1.0, 1.0));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    float fbm(vec2 p) {
      float v = 0.0;
      float a = 0.5;
      mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
      for (int i = 0; i < 4; i++) {
        v += a * noise(p);
        p = rot * p * 2.02 + vec2(17.3, 9.2);
        a *= 0.5;
      }
      return v;
    }

    // Smooth maximum (soft union for positive-inside hole field)
    float smax(float a, float b, float k) {
      float h = max(k - abs(a - b), 0.0);
      return max(a, b) + (h * h) / (4.0 * k);
    }

    // Cover-fit UV with optional zoom
    vec2 coverUv(vec2 uv, float canvasAspect, float texAspect, float zoom) {
      vec2 centered = uv - 0.5;
      if (canvasAspect > texAspect) {
        centered.y *= texAspect / canvasAspect;
      } else {
        centered.x *= canvasAspect / texAspect;
      }
      centered /= zoom;
      return centered + 0.5;
    }

    void main() {
      // Aspect-corrected coords: origin at centre, height = 1.0
      vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);

      float field = -2.0;

      if (uMode == 0) {
        // Hero base hole: centre (0, -0.03), squeezed 14% horizontally, radius 0.235 * uOpen
        vec2 hc = vec2(0.0, -0.03);
        vec2 q = p - hc;
        vec2 qs = vec2(q.x / 0.86, q.y);
        float baseR = 0.235 * max(uOpen, 0.0);
        float lowNoise = (fbm(p * 3.8 + vec2(2.1, -1.4)) - 0.5) * 0.16; // +-0.08
        float baseHole = (baseR + lowNoise * smoothstep(0.0, 0.25, uOpen)) - length(qs);
        if (uOpen <= 0.001) {
          baseHole = -2.0;
        }
        field = baseHole;
      } else {
        // Night band: ragged slightly slanted vertical split at ~60% across (x ~= 0.10 * uAspect)
        float targetX = 0.10 * uAspect;
        float startX = 0.58 * uAspect;
        float splitX = mix(startX, targetX, uOpen);
        float slant = p.y * 0.14;
        float splitNoise = (fbm(vec2(p.y * 2.6 + 3.7, 1.9)) - 0.5) * 0.34; // +-0.17
        field = (p.x - (splitX + slant + splitNoise));
      }

      // Live cursor tear (0.075 radius while pointer is over canvas)
      if (uPointerActive > 0.01) {
        float liveCircle = 0.075 * uPointerActive - length(p - uPointer);
        field = smax(field, liveCircle, 0.045);
      }

      // Up to 18 trailing / click cursor tears
      for (int i = 0; i < 18; i++) {
        vec4 t = uTears[i];
        if (t.z > 0.001) {
          float c = t.z - length(p - t.xy);
          field = smax(field, c, 0.045);
        }
      }

      // Three octaves of ragged paper edge noise
      float edgeNoise =
        (noise(p * 13.0 + vec2(4.2, 1.7)) - 0.5) * 0.10 +
        (noise(p * 42.0 + vec2(-9.1, 6.3)) - 0.5) * 0.044 +
        (noise(p * 120.0 + vec2(15.4, -12.8)) - 0.5) * 0.012;
      field += edgeNoise;

      // Sky UV: cover-fitted, zoomed 6%, 2-min sideways drift +-1.2%, slow noise flow 0.6%, pointer shift 0.6%
      vec2 skyUv = coverUv(vUv, uAspect, uSkyAspect, 1.06);
      float drift = sin(uTime * 6.2831853 / 120.0) * 0.012;
      vec2 flow = vec2(
        fbm(vUv * 2.5 + vec2(uTime * 0.015, 0.0)) - 0.5,
        fbm(vUv * 2.5 + vec2(0.0, uTime * 0.012 + 5.1)) - 0.5
      ) * 0.012;
      skyUv += vec2(drift, 0.0) + flow + uPointerNorm * 0.006;
      vec3 skyCol = texture2D(uSky, clamp(skyUv, 0.001, 0.999)).rgb;

      // Underneath UV: cover-fitted, zoomed 10%, opposite pointer shift 1.6%
      vec2 underUv = coverUv(vUv, uAspect, uUnderAspect, 1.10);
      underUv -= uPointerNorm * 0.016;
      vec3 underCol = texture2D(uUnder, clamp(underUv, 0.001, 0.999)).rgb;

      // Paper core & lifted lip just outside the hole (field <= 0)
      float distOut = max(-field, 0.0);
      float coreWidth = mix(0.007, 0.023, noise(p * 26.0 + vec2(3.1, 7.4)));
      float fibre = (noise(p * 190.0) - 0.5) * 0.055 + (noise(p * 75.0) - 0.5) * 0.03;
      vec3 paperCore = vec3(0.984, 0.980, 0.965) + fibre; // #fbfaf6 + fibre
      // Darken slightly right at the hole rim
      float rimDark = mix(0.84, 1.0, smoothstep(0.0, coreWidth * 0.45, distOut));
      paperCore *= rimDark;

      // Lifted lip outside the core: darkened up to 13% in a 0.05-wide band + thin highlight before core
      float lipDist = max(distOut - coreWidth, 0.0);
      float lipShadow = 1.0 - 0.13 * (1.0 - smoothstep(0.0, 0.05, lipDist));
      float lipHighlight = 0.055 * (1.0 - smoothstep(0.0, 0.006, lipDist));
      vec3 shadedSky = skyCol * lipShadow + lipHighlight;

      float coreMask = 1.0 - smoothstep(coreWidth - 0.0025, coreWidth + 0.0025, distOut);
      vec3 topLayer = mix(shadedSky, paperCore, coreMask);

      // Inside the hole: darkened to 42% at rim, reaching full brightness 0.075 in
      float innerLight = mix(0.42, 1.0, smoothstep(0.0, 0.075, max(field, 0.0)));
      vec3 innerLayer = underCol * innerLight;

      float holeAlpha = smoothstep(-0.002, 0.002, field);
      vec3 col = mix(topLayer, innerLayer, holeAlpha);

      // Hand (Hero mode only)
      if (uMode == 0 && uOpen > 0.48) {
        float handProg = smoothstep(0.50, 0.95, uOpen);
        float dropY = (1.0 - handProg) * 0.05;
        vec2 handCenter = vec2(0.045, -0.03 - 0.165 + dropY);
        vec2 handLocal = (p - handCenter) / 0.5 + 0.5; // square 0.5 units wide
        // Flip Y for WebGL texture orientation
        vec2 handUv = vec2(handLocal.x, 1.0 - handLocal.y);

        // Soft offset shadow cast by hand onto the paper (outside the hole)
        vec2 shadowUv = handUv + vec2(-0.03, -0.045);
        if (shadowUv.x > 0.0 && shadowUv.x < 1.0 && shadowUv.y > 0.0 && shadowUv.y < 1.0) {
          float shA = texture2D(uHand, shadowUv).a;
          float wristFadeSh = 1.0 - smoothstep(0.45, 0.96, shadowUv.x) * smoothstep(0.55, 0.02, shadowUv.y);
          float paperOnly = 1.0 - holeAlpha;
          col *= 1.0 - shA * wristFadeSh * paperOnly * 0.42 * handProg;
        }

        if (handUv.x > 0.0 && handUv.x < 1.0 && handUv.y > 0.0 && handUv.y < 1.0) {
          vec4 handTex = texture2D(uHand, handUv);
          // Fade wrist corner (top-right: high x, low y in flipped UV) over inner half
          float wristMask = smoothstep(0.48, 0.98, handUv.x) * smoothstep(0.52, 0.0, handUv.y);
          float alpha = handTex.a * (1.0 - wristMask) * handProg;
          // Inside hole shaded to 62%; outside fully lit
          float handShade = mix(1.0, 0.62, holeAlpha);
          col = mix(col, handTex.rgb * handShade, alpha);
        }
      }

      // Animated film grain +-0.9%
      float grain = (hash(vUv * vec2(1200.0, 900.0) + fract(uTime * 13.7)) - 0.5) * 0.018;
      col += grain;

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `;

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  function createShader(gl, type, source) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error("Shader error:", gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createTexture(gl, img) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    return tex;
  }

  function createPlaceholderTex(gl) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 0])
    );
    return tex;
  }

  function easeOutQuartOvershoot(t) {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    const base = 1 - Math.pow(1 - t, 4);
    const overshoot = Math.sin(t * Math.PI) * 0.045 * (1 - t);
    return base + overshoot;
  }

  function smoothstep(edge0, edge1, x) {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }

  function createTearCanvas(canvas, options) {
    if (!canvas) return null;
    const gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "high-performance" });
    if (!gl) return null;

    const vs = createShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = createShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return null;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const loc = {
      uSky: gl.getUniformLocation(prog, "uSky"),
      uUnder: gl.getUniformLocation(prog, "uUnder"),
      uHand: gl.getUniformLocation(prog, "uHand"),
      uTime: gl.getUniformLocation(prog, "uTime"),
      uAspect: gl.getUniformLocation(prog, "uAspect"),
      uSkyAspect: gl.getUniformLocation(prog, "uSkyAspect"),
      uUnderAspect: gl.getUniformLocation(prog, "uUnderAspect"),
      uOpen: gl.getUniformLocation(prog, "uOpen"),
      uMode: gl.getUniformLocation(prog, "uMode"),
      uPointer: gl.getUniformLocation(prog, "uPointer"),
      uPointerNorm: gl.getUniformLocation(prog, "uPointerNorm"),
      uPointerActive: gl.getUniformLocation(prog, "uPointerActive"),
      uTears: gl.getUniformLocation(prog, "uTears"),
    };

    const MAX_TEARS = 18;
    const tears = [];
    const tearArray = new Float32Array(MAX_TEARS * 4);

    let aspect = 1.6;
    let skyAspect = 16 / 9;
    let underAspect = 16 / 9;
    let ready = false;
    let isVisible = true;
    let openedAt = null;

    let pointer = { x: 0, y: 0 };
    let pointerNorm = { x: 0, y: 0 };
    let smoothNorm = { x: 0, y: 0 };
    let pointerActive = 0;
    let targetActive = 0;
    let lastTearPos = null;
    let hasMoved = false;

    const tearLife = options.tearLife || 2.8;
    const mode = options.mode || 0;

    function resize() {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      aspect = rect.width / Math.max(1, rect.height);
      gl.viewport(0, 0, canvas.width, canvas.height);
    }

    function clientToAspect(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const nx = (clientX - rect.left) / Math.max(1, rect.width);
      const ny = 1 - (clientY - rect.top) / Math.max(1, rect.height);
      return {
        x: (nx - 0.5) * aspect,
        y: ny - 0.5,
        normX: (nx - 0.5) * 2,
        normY: (ny - 0.5) * 2,
      };
    }

    function addTear(x, y, radius, life) {
      const now = performance.now() / 1000;
      if (tears.length >= MAX_TEARS) {
        tears.shift();
      }
      tears.push({ x, y, maxR: radius, born: now, life });
    }

    function onMove(clientX, clientY) {
      const pos = clientToAspect(clientX, clientY);
      pointer.x = pos.x;
      pointer.y = pos.y;
      pointerNorm.x = pos.normX;
      pointerNorm.y = pos.normY;
      targetActive = 1;

      if (!hasMoved) {
        hasMoved = true;
        if (options.onFirstMove) options.onFirstMove();
      }

      if (!REDUCED_MOTION) {
        if (!lastTearPos) {
          lastTearPos = { x: pos.x, y: pos.y };
        } else {
          const dx = pos.x - lastTearPos.x;
          const dy = pos.y - lastTearPos.y;
          if (Math.hypot(dx, dy) >= 0.055) {
            const r = 0.085 + Math.random() * 0.03;
            addTear(pos.x, pos.y, r, tearLife);
            lastTearPos = { x: pos.x, y: pos.y };
          }
        }
      }
    }

    canvas.addEventListener("pointermove", (e) => {
      onMove(e.clientX, e.clientY);
    });

    canvas.addEventListener("pointerenter", (e) => {
      onMove(e.clientX, e.clientY);
    });

    canvas.addEventListener("pointerleave", () => {
      targetActive = 0;
      lastTearPos = null;
    });

    canvas.addEventListener("pointerdown", (e) => {
      const pos = clientToAspect(e.clientX, e.clientY);
      pointer.x = pos.x;
      pointer.y = pos.y;
      targetActive = 1;
      lastTearPos = { x: pos.x, y: pos.y };
      if (!REDUCED_MOTION) {
        addTear(pos.x, pos.y, 0.17, 4.2);
      }
      if (!hasMoved) {
        hasMoved = true;
        if (options.onFirstMove) options.onFirstMove();
      }
    });

    canvas.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches && e.touches[0]) {
          onMove(e.touches[0].clientX, e.touches[0].clientY);
        }
      },
      { passive: true }
    );

    const io = new IntersectionObserver(
      (entries) => {
        isVisible = entries[0].isIntersecting;
        if (isVisible && ready && openedAt === null) {
          openedAt = performance.now() / 1000;
        }
      },
      { threshold: 0.02 }
    );
    io.observe(canvas);

    window.addEventListener("resize", resize);
    resize();

    const loaders = [loadImage(options.skySrc), loadImage(options.underSrc)];
    if (options.handSrc) loaders.push(loadImage(options.handSrc));

    Promise.all(loaders)
      .then((imgs) => {
        const skyImg = imgs[0];
        const underImg = imgs[1];
        const handImg = imgs[2] || null;

        skyAspect = skyImg.naturalWidth / Math.max(1, skyImg.naturalHeight);
        underAspect = underImg.naturalWidth / Math.max(1, underImg.naturalHeight);

        const skyTex = createTexture(gl, skyImg);
        const underTex = createTexture(gl, underImg);
        const handTex = handImg ? createTexture(gl, handImg) : createPlaceholderTex(gl);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, skyTex);
        gl.uniform1i(loc.uSky, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, underTex);
        gl.uniform1i(loc.uUnder, 1);

        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, handTex);
        gl.uniform1i(loc.uHand, 2);

        ready = true;
        if (isVisible && openedAt === null) {
          openedAt = performance.now() / 1000;
        }
        render();
      })
      .catch(() => {
        // Fallback: CSS background sky photo stays visible
      });

    function render() {
      requestAnimationFrame(render);
      if (!ready || !isVisible) return;

      resize();
      const now = performance.now() / 1000;

      let openVal = 1.0;
      if (!REDUCED_MOTION && openedAt !== null) {
        const elapsed = now - openedAt - 0.35;
        if (elapsed <= 0) {
          openVal = 0;
        } else if (elapsed < 1.5) {
          openVal = easeOutQuartOvershoot(elapsed / 1.5);
        } else {
          openVal = 1.0;
        }
      }

      pointerActive += (targetActive - pointerActive) * 0.14;
      smoothNorm.x += (pointerNorm.x - smoothNorm.x) * 0.08;
      smoothNorm.y += (pointerNorm.y - smoothNorm.y) * 0.08;

      // Update cursor tears
      tearArray.fill(0);
      for (let i = tears.length - 1; i >= 0; i--) {
        const t = tears[i];
        const age = (now - t.born) / t.life;
        if (age >= 1) {
          tears.splice(i, 1);
        }
      }
      for (let i = 0; i < tears.length; i++) {
        const t = tears[i];
        const age = (now - t.born) / t.life;
        const grow = smoothstep(0, 0.07, age);
        const shrink = 1 - smoothstep(0.07, 1.0, age);
        const r = t.maxR * grow * shrink;
        tearArray[i * 4] = t.x;
        tearArray[i * 4 + 1] = t.y;
        tearArray[i * 4 + 2] = r;
        tearArray[i * 4 + 3] = 1;
      }

      gl.uniform1f(loc.uTime, REDUCED_MOTION ? 0 : now);
      gl.uniform1f(loc.uAspect, aspect);
      gl.uniform1f(loc.uSkyAspect, skyAspect);
      gl.uniform1f(loc.uUnderAspect, underAspect);
      gl.uniform1f(loc.uOpen, openVal);
      gl.uniform1i(loc.uMode, mode);
      gl.uniform2f(loc.uPointer, pointer.x, pointer.y);
      gl.uniform2f(loc.uPointerNorm, REDUCED_MOTION ? 0 : smoothNorm.x, REDUCED_MOTION ? 0 : smoothNorm.y);
      gl.uniform1f(loc.uPointerActive, REDUCED_MOTION ? 0 : pointerActive);
      gl.uniform4fv(loc.uTears, tearArray);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    return true;
  }

  const heroHint = document.getElementById("hero-hint");
  createTearCanvas(document.getElementById("hero-canvas"), {
    mode: 0,
    tearLife: 2.8,
    skySrc: ASSETS.sky,
    underSrc: ASSETS.painting,
    handSrc: ASSETS.hand,
    onFirstMove: () => {
      if (heroHint) heroHint.classList.add("is-hidden");
    },
  });

  createTearCanvas(document.getElementById("night-canvas"), {
    mode: 1,
    tearLife: 3.6,
    skySrc: ASSETS.sky,
    underSrc: ASSETS.night,
    handSrc: null,
  });

  /* =========================================================
     3. NAV DRAWER & SCROLL REVEALS
     ========================================================= */
  const menuBtn = document.getElementById("menu-btn");
  const navDrawer = document.getElementById("nav-drawer");

  if (menuBtn && navDrawer) {
    menuBtn.addEventListener("click", () => {
      const open = navDrawer.classList.toggle("is-open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });

    navDrawer.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => {
        navDrawer.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
      });
    });

    document.addEventListener("click", (e) => {
      if (!menuBtn.contains(e.target) && !navDrawer.contains(e.target)) {
        navDrawer.classList.remove("is-open");
        menuBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  const revealEls = document.querySelectorAll("[data-reveal], [data-line-reveal]");
  if (REDUCED_MOTION || !("IntersectionObserver" in window)) {
    revealEls.forEach((el) => el.classList.add("is-visible"));
  } else {
    const revealIO = new IntersectionObserver(
      (entries) => {
        let batchIndex = 0;
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const delay = batchIndex * 70;
            batchIndex++;
            setTimeout(() => entry.target.classList.add("is-visible"), delay);
            revealIO.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.14 }
    );
    revealEls.forEach((el) => revealIO.observe(el));
  }

  /* =========================================================
     4. INTERACTIVE FEATURES TABS + FLOATING GLASS CHART CARD
     ========================================================= */
  const TABS = [
    {
      heading: "Isolate every checkable claim",
      para: "Factora breaks viral posts, headlines, and short articles into up to 3 core factual claims ready for live verification.",
      items: [
        { label: "Claim Parsing", desc: "Extracts checkable statements cleanly" },
        { label: "Context Lock", desc: "Preserves dates, names, and numbers" },
        { label: "Multi-Claim", desc: "Splits compound posts into 3 checks" },
        { label: "Zero Guesswork", desc: "Marks thin evidence as Unverified" },
      ],
      tag: "Claims checked",
      bars: [14, 56, 74, 100, 74, 56, 56],
      activeDay: 2, // Wed
      guide: 60,
    },
    {
      heading: "Search live web sources first",
      para: "Instead of guessing from memory, Factora retrieves real-time web articles and cross-references primary evidence.",
      items: [
        { label: "Live Search", desc: "Checks current reporting on every run" },
        { label: "Source Links", desc: "Returns clickable URLs you can inspect" },
        { label: "Fresh Index", desc: "Handles recent events and updates" },
        { label: "Grounded Only", desc: "Never fabricates citations or facts" },
      ],
      tag: "Sources cited",
      bars: [40, 48, 62, 70, 96, 30, 22],
      activeDay: 4, // Fri
      guide: 38,
    },
    {
      heading: "Clear labels, zero guesswork",
      para: "Every claim receives a transparent verdict—Supported, Partially Supported, Contradicted, or Unverified—with reasoning.",
      items: [
        { label: "Supported", desc: "Confirmed directly by reliable sources" },
        { label: "Partially True", desc: "Flags mixed facts and missing context" },
        { label: "Contradicted", desc: "Refuted clearly by primary evidence" },
        { label: "Unverified", desc: "Refuses to guess when evidence is thin" },
      ],
      tag: "Accuracy",
      bars: [30, 44, 58, 88, 72, 90, 64],
      activeDay: 3, // Thu
      guide: 50,
    },
    {
      heading: "Verify before you believe or share",
      para: "Skip opening ten browser tabs. Get plain-English explanations and clickable source citations in seconds.",
      items: [
        { label: "3,000 Chars", desc: "Handles headlines or short articles" },
        { label: "Instant API", desc: "Backed by fast compound web search" },
        { label: "Plain English", desc: "2–3 sentence verdict explanations" },
        { label: "Clickable Proof", desc: "Inspect every underlying article" },
      ],
      tag: "Avg checks",
      bars: [52, 92, 66, 60, 78, 36, 44],
      activeDay: 1, // Tue
      guide: 30,
    },
  ];

  const tabBar = document.getElementById("tab-bar");
  const tabSlab = document.getElementById("tab-slab");
  const tabProgress = document.getElementById("tab-progress");
  const tabBtns = Array.from(document.querySelectorAll(".tab-btn"));
  const tabCopy = document.getElementById("tab-copy");
  const featuresHeading = document.getElementById("features-heading");
  const featuresPara = document.getElementById("features-para");
  const featureItemsEl = document.getElementById("feature-items");
  const chartGuide = document.getElementById("chart-guide");
  const chartTag = document.getElementById("chart-tag");
  const barCols = Array.from(document.querySelectorAll("#chart-bars .bar-col"));

  let currentTab = 0;
  let autoAdvance = !REDUCED_MOTION;
  let isHoveringTabs = false;
  let progressMs = 0;
  let lastTick = performance.now();
  const AUTO_MS = 4200;

  function applyTab(index, animateSwap) {
    currentTab = index;
    const data = TABS[index];

    if (tabSlab) {
      tabSlab.style.transform = `translateX(${index * 100}%)`;
    }

    tabBtns.forEach((btn, i) => {
      const active = i === index;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });

    const updateText = () => {
      if (featuresHeading) featuresHeading.textContent = data.heading;
      if (featuresPara) featuresPara.textContent = data.para;
      if (featureItemsEl) {
        const cards = featureItemsEl.querySelectorAll(".feature-item");
        data.items.forEach((item, i) => {
          if (!cards[i]) return;
          const lbl = cards[i].querySelector(".feat-label");
          const desc = cards[i].querySelector(".feat-desc");
          if (lbl) lbl.textContent = item.label;
          if (desc) desc.textContent = item.desc;
        });
      }
    };

    if (animateSwap && !REDUCED_MOTION && tabCopy && featureItemsEl) {
      tabCopy.classList.add("is-swapping");
      featureItemsEl.classList.add("is-swapping");
      setTimeout(() => {
        updateText();
        tabCopy.classList.remove("is-swapping");
        featureItemsEl.classList.remove("is-swapping");
      }, 220);
    } else {
      updateText();
    }

    if (chartTag) chartTag.textContent = data.tag;
    if (chartGuide) chartGuide.style.bottom = `${data.guide}%`;

    barCols.forEach((col, i) => {
      const fill = col.querySelector(".bar-fill");
      const isActive = i === data.activeDay;
      col.classList.toggle("is-active", isActive);
      if (fill) {
        if (isActive && !fill.querySelector(".bar-dot")) {
          const dot = document.createElement("span");
          dot.className = "bar-dot";
          const dash = document.createElement("span");
          dash.className = "bar-dash";
          fill.appendChild(dot);
          fill.appendChild(dash);
        }
        fill.style.transitionDelay = `${i * 45}ms`;
        fill.style.height = `${data.bars[i]}%`;
      }
    });
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      autoAdvance = false;
      if (tabProgress) tabProgress.style.width = "0%";
      const idx = Number(btn.dataset.tab || 0);
      if (idx !== currentTab) applyTab(idx, true);
    });
  });

  if (tabBar) {
    tabBar.addEventListener("mouseenter", () => {
      isHoveringTabs = true;
    });
    tabBar.addEventListener("mouseleave", () => {
      isHoveringTabs = false;
      lastTick = performance.now();
    });
  }

  function tickAutoTabs(now) {
    requestAnimationFrame(tickAutoTabs);
    if (!autoAdvance) return;
    const dt = now - lastTick;
    lastTick = now;
    if (isHoveringTabs) return;

    progressMs += dt;
    const pct = Math.min(100, (progressMs / AUTO_MS) * 100);
    if (tabProgress) tabProgress.style.width = `${pct}%`;

    if (progressMs >= AUTO_MS) {
      progressMs = 0;
      applyTab((currentTab + 1) % TABS.length, true);
    }
  }

  applyTab(0, false);
  if (autoAdvance) requestAnimationFrame(tickAutoTabs);

  /* Statues & Glass Chart Card Parallax */
  const featuresStage = document.getElementById("features-stage");
  const statuesImg = document.getElementById("statues-img");
  const glassCard = document.getElementById("glass-chart-wrap");

  if (featuresStage && statuesImg && glassCard && !REDUCED_MOTION) {
    featuresStage.addEventListener("pointermove", (e) => {
      const rect = featuresStage.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      const ny = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
      statuesImg.style.transform = `translate3d(${(-nx * 10).toFixed(2)}px, ${(-ny * 10).toFixed(2)}px, 0)`;
      glassCard.style.transform = `translate3d(${(nx * 14).toFixed(2)}px, ${(ny * 14).toFixed(2)}px, 0) rotateY(${(
        nx * 4
      ).toFixed(2)}deg) rotateX(${(-ny * 4).toFixed(2)}deg)`;
    });

    featuresStage.addEventListener("pointerleave", () => {
      statuesImg.style.transform = "translate3d(0, 0, 0)";
      glassCard.style.transform = "translate3d(0, 0, 0) rotateY(0deg) rotateX(0deg)";
    });
  }

  /* =========================================================
     5. FACTORA LIVE FACT-CHECKER (/api/verify — unchanged backend)
     ========================================================= */
  const isLocal =
    window.location.protocol === "file:" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.hostname === "localhost";
  const API_URL = isLocal ? "http://127.0.0.1:5000" : "";
  const MAX_CHARS = 3000;

  const VERDICT_META = {
    SUPPORTED: { label: "SUPPORTED", className: "badge-supported" },
    PARTIALLY_SUPPORTED: { label: "PARTIALLY SUPPORTED", className: "badge-partially" },
    UNVERIFIED: { label: "UNVERIFIED", className: "badge-unverified" },
    CONTRADICTED: { label: "CONTRADICTED", className: "badge-contradicted" },
  };

  const claimInput = document.getElementById("claim-input");
  const charCountEl = document.getElementById("char-count");
  const verifyBtn = document.getElementById("verify-btn");
  const errorBox = document.getElementById("error-box");
  const fclLoader = document.getElementById("fcl-loader");
  const fclTrackFill = document.getElementById("fcl-track-fill");
  const fclRetry = document.getElementById("fcl-retry");
  const fclRows = fclLoader ? Array.from(fclLoader.querySelectorAll(".fcl-row")) : [];
  const resultsSection = document.getElementById("results-section");
  const overallBadge = document.getElementById("overall-badge");
  const claimsContainer = document.getElementById("claims-container");
  const heroStartBtn = document.getElementById("hero-start-btn");
  const exampleButtons = document.querySelectorAll(".btn-example");

  function updateCharCount() {
    if (!claimInput || !charCountEl) return;
    const length = claimInput.value.length;
    charCountEl.textContent = `${length} / ${MAX_CHARS} characters`;
    charCountEl.classList.toggle("over-limit", length > MAX_CHARS);
  }

  function showError(message) {
    if (!errorBox) return;
    errorBox.textContent = message;
    errorBox.classList.remove("hidden");
  }

  function clearError() {
    if (!errorBox) return;
    errorBox.textContent = "";
    errorBox.classList.add("hidden");
  }

  const FCL_STEP_LABELS = [
    "Reading claim",
    "Searching sources",
    "Cross-checking",
    "Writing verdict",
  ];

  const FCL_ICONS = {
    pending:
      '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.25" stroke="currentColor" stroke-width="1.6"/></svg>',
    active:
      '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.25" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.8"/><path d="M10 2.75A7.25 7.25 0 0 1 17.25 10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    done:
      '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.75" fill="currentColor"/><path d="M6.7 10.2l2.1 2.2 4.6-4.7" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    error:
      '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.75" fill="currentColor"/><path d="M7.2 7.2l5.6 5.6M12.8 7.2l-5.6 5.6" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/></svg>',
  };

  let isSubmitting = false;
  let activeRunId = 0;
  let fclCurrentStep = 0;
  let fclTimers = [];

  function clearFclTimers() {
    fclTimers.forEach((id) => clearTimeout(id));
    fclTimers = [];
  }

  function scheduleFcl(fn, ms) {
    const id = setTimeout(() => {
      fclTimers = fclTimers.filter((t) => t !== id);
      fn();
    }, ms);
    fclTimers.push(id);
    return id;
  }

  function setButtonLoading(loading) {
    isSubmitting = loading;
    if (verifyBtn) {
      verifyBtn.disabled = loading;
      verifyBtn.textContent = loading ? "Verifying..." : "Verify Claim";
    }
  }

  function setFclRowState(index, state, customLabel) {
    const row = fclRows[index];
    if (!row) return;
    row.setAttribute("data-state", state);
    const iconEl = row.querySelector(".fcl-icon");
    const labelEl = row.querySelector(".fcl-label");
    if (iconEl) iconEl.innerHTML = FCL_ICONS[state] || FCL_ICONS.pending;
    if (labelEl) {
      labelEl.textContent =
        typeof customLabel === "string" ? customLabel : FCL_STEP_LABELS[index] || "";
    }
  }

  function updateFclTrack(completedCount) {
    if (!fclTrackFill) return;
    const ratio = Math.max(0, Math.min(1, completedCount / FCL_STEP_LABELS.length));
    fclTrackFill.style.transform = `scaleY(${ratio})`;
  }

  function hideFclLoader() {
    clearFclTimers();
    if (!fclLoader) return;
    fclLoader.classList.remove("is-shown", "is-fading-out");
    fclLoader.classList.add("hidden");
    if (fclRetry) fclRetry.classList.add("hidden");
  }

  function startFclLoader(runId) {
    clearFclTimers();
    fclCurrentStep = 0;
    if (!fclLoader) return;

    fclRows.forEach((_, idx) => setFclRowState(idx, idx === 0 ? "active" : "pending"));
    updateFclTrack(0);
    if (fclRetry) fclRetry.classList.add("hidden");

    fclLoader.classList.remove("hidden", "is-fading-out", "is-shown");
    void fclLoader.offsetWidth;
    fclLoader.classList.add("is-shown");

    function advanceNext() {
      if (runId !== activeRunId) return;
      if (fclCurrentStep >= FCL_STEP_LABELS.length - 1) return; // Last step stays active until API responds

      setFclRowState(fclCurrentStep, "done");
      fclCurrentStep += 1;
      setFclRowState(fclCurrentStep, "active");
      updateFclTrack(fclCurrentStep);

      if (fclCurrentStep < FCL_STEP_LABELS.length - 1) {
        const delay = 1200 + Math.random() * 600;
        scheduleFcl(advanceNext, delay);
      }
    }

    const firstDelay = 1200 + Math.random() * 600;
    scheduleFcl(advanceNext, firstDelay);
  }

  function completeFclLoader(runId, onComplete) {
    clearFclTimers();
    if (!fclLoader || runId !== activeRunId) {
      if (runId === activeRunId && onComplete) onComplete();
      return;
    }

    const stepDelay = REDUCED_MOTION ? 0 : 150;
    const holdMs = REDUCED_MOTION ? 0 : 400;
    const fadeMs = REDUCED_MOTION ? 0 : 220;

    function finishAll() {
      if (runId !== activeRunId) return;
      updateFclTrack(FCL_STEP_LABELS.length);

      scheduleFcl(() => {
        if (runId !== activeRunId) return;
        fclLoader.classList.add("is-fading-out");
        scheduleFcl(() => {
          if (runId !== activeRunId) return;
          hideFclLoader();
          if (onComplete) onComplete();
        }, fadeMs);
      }, holdMs);
    }

    function fastForward() {
      if (runId !== activeRunId) return;
      setFclRowState(fclCurrentStep, "done");
      updateFclTrack(fclCurrentStep + 1);

      if (fclCurrentStep < FCL_STEP_LABELS.length - 1) {
        fclCurrentStep += 1;
        setFclRowState(fclCurrentStep, "active");
        scheduleFcl(fastForward, stepDelay);
      } else {
        finishAll();
      }
    }

    fastForward();
  }

  function failFclLoader(runId, errorMessage) {
    clearFclTimers();
    if (runId !== activeRunId) return;
    setFclRowState(fclCurrentStep, "error", "Something went wrong");
    if (fclRetry) fclRetry.classList.remove("hidden");
    showError(errorMessage);
    setButtonLoading(false);
  }

  function hideResults() {
    if (!resultsSection) return;
    resultsSection.classList.remove("is-visible");
    resultsSection.classList.add("hidden");
  }

  function showResults() {
    if (!resultsSection) return;
    resultsSection.classList.remove("hidden");
    void resultsSection.offsetWidth;
    requestAnimationFrame(() => {
      resultsSection.classList.add("is-visible");
    });
  }

  function applyBadge(el, verdict) {
    const meta = VERDICT_META[verdict] || VERDICT_META.UNVERIFIED;
    el.textContent = meta.label;
    el.className = `badge ${meta.className}`;
  }

  function isSafeHttpUrl(url) {
    return typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"));
  }

  function renderResults(data) {
    claimsContainer.innerHTML = "";

    const safeData = data && typeof data === "object" ? data : {};
    const overall = String(safeData.overall_verdict || "UNVERIFIED").toUpperCase();
    applyBadge(overallBadge, overall);

    const claims = Array.isArray(safeData.claims) ? safeData.claims : [];
    if (claims.length === 0) {
      showError("No claims were returned. Please try rephrasing your input.");
      resultsSection.classList.add("hidden");
      return;
    }

    claims.forEach((item, index) => {
      const card = document.createElement("article");
      card.className = "claim-card";

      const header = document.createElement("div");
      header.className = "claim-card-header";

      const title = document.createElement("h3");
      title.className = "claim-title";
      title.textContent = `Claim ${index + 1}: ${item.claim || ""}`;

      const badge = document.createElement("span");
      applyBadge(badge, (item.verdict || "UNVERIFIED").toUpperCase());

      header.appendChild(title);
      header.appendChild(badge);
      card.appendChild(header);

      const explanation = document.createElement("p");
      explanation.className = "claim-explanation";
      explanation.textContent = item.explanation || "No explanation provided.";
      card.appendChild(explanation);

      const sourcesLabel = document.createElement("div");
      sourcesLabel.className = "sources-label";
      sourcesLabel.textContent = "Sources";
      card.appendChild(sourcesLabel);

      const validSources = Array.isArray(item.sources)
        ? item.sources.filter((src) => src && isSafeHttpUrl(src.url))
        : [];

      if (validSources.length > 0) {
        const list = document.createElement("ul");
        list.className = "sources-list";

        validSources.forEach((src) => {
          const li = document.createElement("li");
          const link = document.createElement("a");
          link.className = "source-link";
          link.href = src.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = src.title || src.url;
          link.title = src.title || src.url;
          li.appendChild(link);
          list.appendChild(li);
        });

        card.appendChild(list);
      } else {
        const emptyNote = document.createElement("p");
        emptyNote.className = "no-sources";
        emptyNote.textContent = "No verified search sources were found for this claim.";
        card.appendChild(emptyNote);
      }

      claimsContainer.appendChild(card);
    });

    showResults();
  }

  async function handleVerify() {
    if (isSubmitting) return;
    clearError();

    const text = claimInput.value.trim();
    if (!text) {
      hideFclLoader();
      hideResults();
      showError("Please paste a claim or short article before clicking Verify.");
      claimInput.focus();
      return;
    }

    if (text.length > MAX_CHARS) {
      hideFclLoader();
      hideResults();
      showError(`Your input is ${text.length} characters. Maximum allowed is ${MAX_CHARS} characters.`);
      return;
    }

    const runId = ++activeRunId;
    hideResults();
    setButtonLoading(true);
    startFclLoader(runId);

    try {
      const response = await fetch(`${API_URL}/api/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });

      const data = await response.json().catch(() => ({}));

      if (runId !== activeRunId) return;

      if (!response.ok) {
        failFclLoader(runId, data.error || `Request failed with status ${response.status}.`);
        return;
      }

      completeFclLoader(runId, () => {
        if (runId !== activeRunId) return;
        setButtonLoading(false);
        renderResults(data);
      });
    } catch (err) {
      if (runId !== activeRunId) return;
      const target = API_URL || window.location.origin;
      failFclLoader(
        runId,
        `Could not connect to the Factora backend at ${target}. Make sure backend/app.py is running.`
      );
    }
  }

  if (claimInput) claimInput.addEventListener("input", updateCharCount);
  if (verifyBtn) verifyBtn.addEventListener("click", handleVerify);
  if (fclRetry) fclRetry.addEventListener("click", handleVerify);

  window.addEventListener("beforeunload", clearFclTimers);

  exampleButtons.forEach((button) => {
    button.addEventListener("click", () => {
      claimInput.value = button.dataset.example || "";
      updateCharCount();
      clearError();
      if (!isSubmitting) hideFclLoader();
      claimInput.focus();
    });
  });

  if (heroStartBtn && claimInput) {
    heroStartBtn.addEventListener("click", () => {
      setTimeout(() => claimInput.focus(), 300);
    });
  }

  updateCharCount();

  /* =========================================================
     6. INTERACTIVE 3D LOGO VIEWER
     ========================================================= */
  const lvTrigger = document.getElementById("logo-viewer-trigger");
  const lvTriggerImg = document.getElementById("logo-trigger-img");
  const lvOverlay = document.getElementById("lv-overlay");
  const lvClose = document.getElementById("lv-close");
  const lvStage = document.getElementById("lv-stage");
  const lvFlip = document.getElementById("lv-flip");
  const lvFloat = document.getElementById("lv-float");
  const lvRotator = document.getElementById("lv-rotator");

  // Preload big 1024x1024 transparent cube image to avoid first-click flash
  const lvPreload = new Image();
  lvPreload.src = "factora-cube.png";

  if (lvTrigger && lvOverlay && lvClose && lvStage && lvFlip && lvFloat && lvRotator) {
    let isOpen = false;
    let isTransitioning = false;
    let isDragging = false;
    let activePointerId = null;
    let rafId = null;
    let openTimer = null;
    let closeTimer = null;
    let fadeTimer = null;
    let lastFrameTime = 0;

    let rotX = 0;
    let rotY = 0;
    let velX = 0;
    let velY = 0;
    let lastX = 0;
    let lastY = 0;

    const IDLE_SPIN_Y = 0.4; // ~0.4deg per 60fps frame

    function applyRotation() {
      lvRotator.style.transform = `rotateX(${rotX.toFixed(2)}deg) rotateY(${rotY.toFixed(2)}deg)`;
    }

    function getFlipTransform() {
      const sourceEl = lvTriggerImg || lvTrigger;
      const logoRect = sourceEl.getBoundingClientRect();
      const stageRect = lvStage.getBoundingClientRect();
      const dx = logoRect.left + logoRect.width / 2 - (stageRect.left + stageRect.width / 2);
      const dy = logoRect.top + logoRect.height / 2 - (stageRect.top + stageRect.height / 2);
      const scale = Math.max(0.05, logoRect.width / Math.max(1, stageRect.width));
      return `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    }

    function stopLoop() {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    }

    function tick(now) {
      if (!isOpen) {
        rafId = null;
        return;
      }
      rafId = requestAnimationFrame(tick);

      const dt = lastFrameTime ? Math.min(2.5, (now - lastFrameTime) / 16.6667) : 1;
      lastFrameTime = now;

      if (!isDragging) {
        rotY += velY * dt;
        rotX = Math.max(-80, Math.min(80, rotX + velX * dt));

        // Decay vertical momentum and gently level tilt back to 0
        velX *= Math.pow(0.92, dt);
        if (Math.abs(velX) < 0.01) velX = 0;

        if (REDUCED_MOTION) {
          velY *= Math.pow(0.92, dt);
          if (Math.abs(velY) < 0.01) velY = 0;
        } else {
          // Decay horizontal momentum smoothly into the slow idle Y spin
          velY += (IDLE_SPIN_Y - velY) * (1 - Math.pow(0.94, dt));
          // Gently level X tilt when vertical drag momentum has settled
          if (Math.abs(velX) < 0.35) {
            rotX *= Math.pow(0.95, dt);
            if (Math.abs(rotX) < 0.05) rotX = 0;
          }
        }

        applyRotation();
      }
    }

    function startLoop() {
      stopLoop();
      lastFrameTime = performance.now();
      rafId = requestAnimationFrame(tick);
    }

    function openViewer() {
      if (isOpen || isTransitioning) return;
      isOpen = true;
      isTransitioning = true;

      clearTimeout(openTimer);
      clearTimeout(closeTimer);
      clearTimeout(fadeTimer);

      rotX = 0;
      rotY = 0;
      velX = 0;
      velY = REDUCED_MOTION ? 0 : IDLE_SPIN_Y;
      isDragging = false;
      activePointerId = null;
      lvStage.classList.remove("is-dragging");
      lvFloat.classList.remove("is-floating");
      applyRotation();

      lvOverlay.hidden = false;
      lvOverlay.setAttribute("aria-hidden", "false");

      // Set starting FLIP transform at the exact navbar logo position
      lvFlip.style.transition = "none";
      lvFlip.style.transform = getFlipTransform();
      void lvFlip.offsetWidth; // force reflow

      requestAnimationFrame(() => {
        lvOverlay.classList.add("is-visible");
        lvFlip.style.transition = REDUCED_MOTION
          ? "none"
          : "transform 0.6s cubic-bezier(0.2, 1.2, 0.3, 1)";
        lvFlip.style.transform = "translate3d(0, 0, 0) scale(1)";

        const settleMs = REDUCED_MOTION ? 0 : 600;
        openTimer = setTimeout(() => {
          isTransitioning = false;
          if (!isOpen) return;
          if (!REDUCED_MOTION) {
            lvFloat.classList.add("is-floating");
          }
          startLoop();
        }, settleMs);
      });

      lvClose.focus({ preventScroll: true });
    }

    function closeViewer() {
      if (!isOpen) return;
      isOpen = false;
      isTransitioning = true;
      isDragging = false;
      activePointerId = null;
      lvStage.classList.remove("is-dragging");

      clearTimeout(openTimer);
      clearTimeout(closeTimer);
      clearTimeout(fadeTimer);
      stopLoop();
      lvFloat.classList.remove("is-floating");

      if (REDUCED_MOTION) {
        lvOverlay.classList.remove("is-visible");
        lvOverlay.hidden = true;
        lvOverlay.setAttribute("aria-hidden", "true");
        isTransitioning = false;
        lvTrigger.focus({ preventScroll: true });
        return;
      }

      // Shrink cube back to the navbar logo first, then fade out overlay
      lvFlip.style.transition = "transform 0.38s cubic-bezier(0.4, 0, 0.2, 1)";
      lvFlip.style.transform = getFlipTransform();

      fadeTimer = setTimeout(() => {
        lvOverlay.classList.remove("is-visible");
      }, 220);

      closeTimer = setTimeout(() => {
        lvOverlay.hidden = true;
        lvOverlay.setAttribute("aria-hidden", "true");
        lvFlip.style.transition = "none";
        lvFlip.style.transform = "translate3d(0, 0, 0) scale(1)";
        isTransitioning = false;
        lvTrigger.focus({ preventScroll: true });
      }, 500);
    }

    lvTrigger.addEventListener("click", openViewer);
    lvClose.addEventListener("click", closeViewer);

    lvOverlay.addEventListener("click", (e) => {
      if (e.target === lvOverlay) {
        closeViewer();
      }
    });

    // Pointer Events for mouse & touch drag rotation
    lvStage.addEventListener("pointerdown", (e) => {
      if (!isOpen) return;
      isDragging = true;
      activePointerId = e.pointerId;
      lvStage.classList.add("is-dragging");
      try {
        lvStage.setPointerCapture(e.pointerId);
      } catch (_) {}
      lastX = e.clientX;
      lastY = e.clientY;
      velX = 0;
      velY = 0;
      if (rafId === null) startLoop();
    });

    lvStage.addEventListener("pointermove", (e) => {
      if (!isDragging || e.pointerId !== activePointerId) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;

      const deltaY = dx * 0.45;
      const deltaX = -dy * 0.45;
      rotY += deltaY;
      rotX = Math.max(-80, Math.min(80, rotX + deltaX));
      velY = deltaY;
      velX = deltaX;
      applyRotation();
    });

    function endDrag(e) {
      if (!isDragging || (e.pointerId !== undefined && e.pointerId !== activePointerId)) return;
      isDragging = false;
      activePointerId = null;
      lvStage.classList.remove("is-dragging");
      try {
        if (e.pointerId !== undefined && lvStage.hasPointerCapture(e.pointerId)) {
          lvStage.releasePointerCapture(e.pointerId);
        }
      } catch (_) {}
    }

    lvStage.addEventListener("pointerup", endDrag);
    lvStage.addEventListener("pointercancel", endDrag);

    // Keyboard: Esc to close, Tab focus trap inside dialog
    document.addEventListener("keydown", (e) => {
      if (!isOpen) return;

      if (e.key === "Escape") {
        e.preventDefault();
        closeViewer();
        return;
      }

      if (e.key === "Tab") {
        const focusables = [lvClose, lvStage];
        const idx = focusables.indexOf(document.activeElement);
        e.preventDefault();
        if (e.shiftKey) {
          const prev = idx <= 0 ? focusables.length - 1 : idx - 1;
          focusables[prev].focus();
        } else {
          const next = idx === -1 || idx >= focusables.length - 1 ? 0 : idx + 1;
          focusables[next].focus();
        }
      }
    });
  }

  /* =========================================================
     7. FOOTER DETAILS PANEL & TYPEWRITER EFFECT
     ========================================================= */
  const dpTrigger = document.getElementById("dp-trigger");
  const dpPanel = document.getElementById("dp-panel");
  const dpClose = document.getElementById("dp-close");
  const dpLine1 = document.getElementById("dp-line-1");
  const dpLine2 = document.getElementById("dp-line-2");

  if (dpTrigger && dpPanel && dpClose && dpLine1 && dpLine2) {
    const LINE_1 =
      "This website was developed in 2026 by a small group of six first-year Cybersecurity Engineering students at Amal Jyothi College of Engineering.";
    const LINE_2_PREFIX = "Developed by ";
    const LINE_2_NAMES = "Jithu, Joe, Jobin, Joel, Jacob, and Jessen.";
    const CHAR_MS = 28;

    let dpOpen = false;
    let startDelayTimer = null;
    let typeInterval = null;
    let hideTimer = null;

    function clearDpTimers() {
      if (startDelayTimer !== null) {
        clearTimeout(startDelayTimer);
        startDelayTimer = null;
      }
      if (typeInterval !== null) {
        clearInterval(typeInterval);
        typeInterval = null;
      }
      if (hideTimer !== null) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    }

    function renderFullText() {
      dpLine1.textContent = LINE_1;
      dpLine2.textContent = LINE_2_PREFIX;
      const strong = document.createElement("strong");
      strong.className = "dp-names";
      strong.textContent = LINE_2_NAMES;
      dpLine2.appendChild(strong);
    }

    function positionPanel() {
      const btnRect = dpTrigger.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 12;

      const pw = dpPanel.offsetWidth || Math.min(vw * 0.9, 560);
      const ph = dpPanel.offsetHeight || 160;

      const btnCenterX = btnRect.left + btnRect.width / 2;
      let left = btnCenterX - pw / 2;
      left = Math.max(margin, Math.min(left, vw - pw - margin));

      let bottom = vh - btnRect.top + 14;
      const maxBottom = Math.max(margin, vh - ph - margin);
      bottom = Math.max(margin, Math.min(bottom, maxBottom));

      const originX = Math.max(16, Math.min(pw - 16, btnCenterX - left));

      dpPanel.style.left = `${left.toFixed(1)}px`;
      dpPanel.style.bottom = `${bottom.toFixed(1)}px`;
      dpPanel.style.transformOrigin = `${originX.toFixed(1)}px 100%`;
    }

    function startTypewriter() {
      clearDpTimers();
      dpLine1.textContent = "";
      dpLine2.textContent = "";

      const cursor = document.createElement("span");
      cursor.className = "dp-cursor";
      cursor.setAttribute("aria-hidden", "true");

      const line1Text = document.createTextNode("");
      dpLine1.appendChild(line1Text);
      dpLine1.appendChild(cursor);

      let line2PrefixNode = null;
      let line2Strong = null;
      let line2NamesNode = null;

      const total1 = LINE_1.length;
      const total2Prefix = LINE_2_PREFIX.length;
      const total2Names = LINE_2_NAMES.length;
      const totalChars = total1 + total2Prefix + total2Names;
      let i = 0;

      typeInterval = setInterval(() => {
        if (!dpOpen) {
          clearDpTimers();
          return;
        }
        i += 1;
        if (i <= total1) {
          line1Text.nodeValue = LINE_1.slice(0, i);
        } else if (i <= total1 + total2Prefix) {
          if (!line2PrefixNode) {
            line2PrefixNode = document.createTextNode("");
            dpLine2.appendChild(line2PrefixNode);
            dpLine2.appendChild(cursor);
          }
          line2PrefixNode.nodeValue = LINE_2_PREFIX.slice(0, i - total1);
        } else if (i <= totalChars) {
          if (!line2Strong) {
            line2Strong = document.createElement("strong");
            line2Strong.className = "dp-names";
            line2NamesNode = document.createTextNode("");
            line2Strong.appendChild(line2NamesNode);
            dpLine2.insertBefore(line2Strong, cursor);
          }
          line2NamesNode.nodeValue = LINE_2_NAMES.slice(0, i - total1 - total2Prefix);
        }

        if (i >= totalChars) {
          clearInterval(typeInterval);
          typeInterval = null;
          if (cursor.parentNode) cursor.parentNode.removeChild(cursor);
        }
      }, CHAR_MS);
    }

    function openDetails() {
      clearDpTimers();
      dpOpen = true;
      dpTrigger.setAttribute("aria-expanded", "true");

      if (REDUCED_MOTION) {
        renderFullText();
      } else {
        dpLine1.textContent = "";
        dpLine2.textContent = "";
      }

      dpPanel.hidden = false;
      positionPanel();
      void dpPanel.offsetWidth; // force reflow so transition runs cleanly

      requestAnimationFrame(() => {
        dpPanel.classList.add("is-open");
      });

      if (!REDUCED_MOTION) {
        startDelayTimer = setTimeout(() => {
          startDelayTimer = null;
          if (dpOpen) startTypewriter();
        }, 420);
      }
    }

    function closeDetails(returnFocus) {
      if (!dpOpen && dpPanel.hidden) return;
      dpOpen = false;
      clearDpTimers();
      dpTrigger.setAttribute("aria-expanded", "false");
      dpPanel.classList.remove("is-open");

      const closeMs = REDUCED_MOTION ? 180 : 420;
      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (!dpOpen) {
          dpPanel.hidden = true;
        }
      }, closeMs);

      if (returnFocus) {
        dpTrigger.focus({ preventScroll: true });
      }
    }

    dpTrigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (dpOpen) {
        closeDetails(true);
      } else {
        openDetails();
      }
    });

    dpClose.addEventListener("click", () => {
      closeDetails(true);
    });

    document.addEventListener("click", (e) => {
      if (!dpOpen) return;
      if (!dpPanel.contains(e.target) && !dpTrigger.contains(e.target)) {
        closeDetails(false);
      }
    });

    document.addEventListener("keydown", (e) => {
      if (!dpOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeDetails(true);
      }
    });

    window.addEventListener("resize", () => {
      if (dpOpen) positionPanel();
    });

    window.addEventListener(
      "scroll",
      () => {
        if (dpOpen) positionPanel();
      },
      { passive: true }
    );
  }
})();
