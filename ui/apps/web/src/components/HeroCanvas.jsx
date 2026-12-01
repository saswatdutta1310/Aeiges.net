import React, { useEffect, useRef, useState } from "react";
import * as THREE from "three";

/**
 * Isolated Three.js spatial telemetry mesh for the Hero Obsidian viewport.
 * Reads live CPU % and chaos activity through refs to avoid React re-renders
 * or WebGL scene teardown on 10Hz telemetry updates.
 */
export function HeroCanvas({ cpuPercent = 0, chaosActive = false }) {
  const mountRef = useRef(null);
  const telemetryRef = useRef({ cpuPercent, chaosActive });
  const [webglError, setWebglError] = useState(false);

  telemetryRef.current = { cpuPercent, chaosActive };

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return undefined;

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power" });
    } catch {
      setWebglError(true);
      return undefined;
    }

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
    camera.position.z = 5.4;

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(container.clientWidth || 420, container.clientHeight || 290);
    container.appendChild(renderer.domElement);

    const group = new THREE.Group();
    scene.add(group);

    // Inner wireframe kernel core
    const coreGeo = new THREE.IcosahedronGeometry(1.42, 1);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0x68f12b,
      wireframe: true,
      transparent: true,
      opacity: 0.78,
    });
    const coreMesh = new THREE.Mesh(coreGeo, coreMat);
    group.add(coreMesh);

    // Outer orbital ring 1
    const ringGeo1 = new THREE.TorusGeometry(2.05, 0.022, 12, 84);
    const ringMat1 = new THREE.MeshBasicMaterial({
      color: 0xf4f3eb,
      transparent: true,
      opacity: 0.45,
    });
    const ring1 = new THREE.Mesh(ringGeo1, ringMat1);
    ring1.rotation.x = Math.PI * 0.36;
    group.add(ring1);

    // Outer orbital ring 2
    const ringGeo2 = new THREE.TorusGeometry(2.38, 0.015, 10, 84);
    const ringMat2 = new THREE.MeshBasicMaterial({
      color: 0x68f12b,
      transparent: true,
      opacity: 0.34,
    });
    const ring2 = new THREE.Mesh(ringGeo2, ringMat2);
    ring2.rotation.y = Math.PI * 0.42;
    group.add(ring2);

    // Telemetry lattice points
    const particleCount = 110;
    const positions = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      const r = 1.9 + Math.random() * 1.6;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
      positions[i * 3 + 2] = r * Math.cos(phi);
    }
    const ptsGeo = new THREE.BufferGeometry();
    ptsGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const ptsMat = new THREE.PointsMaterial({
      color: 0x68f12b,
      size: 0.045,
      transparent: true,
      opacity: 0.72,
    });
    const points = new THREE.Points(ptsGeo, ptsMat);
    group.add(points);

    const pointer = { x: 0, y: 0 };
    const onPointerMove = (ev) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      pointer.x = ((ev.clientX - rect.left) / rect.width - 0.5) * 2;
      pointer.y = ((ev.clientY - rect.top) / rect.height - 0.5) * 2;
    };
    const onPointerLeave = () => {
      pointer.x = 0;
      pointer.y = 0;
    };
    container.addEventListener("pointermove", onPointerMove, { passive: true });
    container.addEventListener("pointerleave", onPointerLeave, { passive: true });

    const resize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w <= 0 || h <= 0) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let rafId = 0;
    let lastTime = performance.now();

    const animate = (now) => {
      const dt = Math.min(0.05, (now - lastTime) / 1000);
      lastTime = now;

      const { cpuPercent: cpu, chaosActive: chaos } = telemetryRef.current;
      const speedBoost = 1 + Math.min(2.5, (Number(cpu) || 0) / 35);
      const targetColor = chaos ? 0xe5484d : 0x68f12b;
      coreMat.color.setHex(targetColor);
      ptsMat.color.setHex(targetColor);

      if (!reduceMotion) {
        coreMesh.rotation.y += dt * 0.42 * speedBoost;
        coreMesh.rotation.x += dt * 0.18 * speedBoost;
        ring1.rotation.z += dt * 0.3 * speedBoost;
        ring2.rotation.z -= dt * 0.22 * speedBoost;
        points.rotation.y -= dt * 0.12;
      }

      group.rotation.y += (pointer.x * 0.35 - group.rotation.y) * 0.06;
      group.rotation.x += (pointer.y * 0.22 - group.rotation.x) * 0.06;

      renderer.render(scene, camera);
      rafId = window.requestAnimationFrame(animate);
    };
    rafId = window.requestAnimationFrame(animate);

    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerleave", onPointerLeave);
      coreGeo.dispose();
      coreMat.dispose();
      ringGeo1.dispose();
      ringMat1.dispose();
      ringGeo2.dispose();
      ringMat2.dispose();
      ptsGeo.dispose();
      ptsMat.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  if (webglError) {
    return (
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "grid",
          placeItems: "center",
          color: "#68F12B",
          fontFamily: "var(--font-mono)",
          fontSize: 12,
        }}
      >
        KERNEL MESH // 10HZ TELEMETRY STREAM ACTIVE
      </div>
    );
  }

  return <div ref={mountRef} style={{ position: "absolute", inset: 0 }} />;
}
