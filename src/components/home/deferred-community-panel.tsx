"use client";

import "./community-stage.css";
import { useEffect, useRef, useState, type ComponentType, type RefObject } from "react";
import { ArrowUpRight, Copy } from "lucide-react";
import { FlowingWaves } from "@/components/flowing-waves";
import {
  CommunityFloatingQrCard,
  CommunityPassShell,
} from "@/components/home/community-pass-shell";
import { ResilientImage } from "@/components/resilient-image";
import { site } from "@/data/site";
import { useEffectsMode } from "@/hooks/use-effects-mode";
import { CommunityCipherPlaceholder } from "./community-cipher-placeholder";

function CommunityLitePanel({
  containerRef,
  includeId = true,
}: {
  containerRef?: RefObject<HTMLElement | null>;
  includeId?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  async function copyNumber() {
    try {
      await navigator.clipboard.writeText(site.qqGroupNumber);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section
      ref={containerRef}
      id={includeId ? "qq-group" : undefined}
      className="community-stage community-stage--lite"
    >
      <FlowingWaves className="text-white opacity-18" />
      <div className="community-lite">
        <div className="community-stage__index">
          <span>02</span>
          <span className="community-stage__index-line" />
          <span>Community</span>
        </div>

        <div className="community-lite__card">
          <div className="community-lite__copy">
            <p>{site.qqGroupPurpose}</p>
            <h2>{site.communityCardTitle}</h2>
            <div className="community-lite__actions">
              <a href={site.qqGroupJoinUrl} target="_blank" rel="noreferrer">
                一键加入群聊
                <ArrowUpRight />
              </a>
              <button type="button" onClick={() => void copyNumber()}>
                <Copy />
                {copied ? "已复制" : site.qqGroupNumber}
              </button>
            </div>
          </div>

          <div className="community-lite__qr">
            <ResilientImage
              src={site.qqGroupQrSrc}
              alt={`${site.qqGroupName}群二维码`}
              width={400}
              height={400}
              loading="eager"
              sizes="(max-width: 767px) 132px, 220px"
            />
          </div>
        </div>
      </div>
    </section>
  );
}

function CommunityEnhancedPlaceholder({
  containerRef,
  includeId = true,
}: {
  containerRef?: RefObject<HTMLElement | null>;
  includeId?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  async function copyNumber() {
    try {
      await navigator.clipboard.writeText(site.qqGroupNumber);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  const actions = (
    <div className="community-pass__actions">
      <a
        href={site.qqGroupJoinUrl}
        target="_blank"
        rel="noreferrer"
        className="community-pass__join"
      >
        一键加入群聊
        <ArrowUpRight />
      </a>
      <button
        type="button"
        className="community-pass__copy-button"
        onClick={() => void copyNumber()}
      >
        <Copy />
        {copied ? "已复制" : site.qqGroupNumber}
      </button>
    </div>
  );

  return (
    <section
      ref={containerRef}
      id={includeId ? "qq-group" : undefined}
      className="community-stage community-stage--placeholder"
    >
      <FlowingWaves className="text-white opacity-18" />
      <div className="community-stage__glow" aria-hidden="true" />
      <div className="community-stage__inner">
        <div className="community-stage__header">
          <div className="community-stage__index">
            <span>02</span>
            <span className="community-stage__index-line" />
            <span>Community</span>
          </div>
          <p>JUFE / COMPUTER SCIENCE NETWORK</p>
        </div>

        <div className="community-stage__viewport">
          <div className="community-stage__interaction">
            <div className="community-stage__scene">
              <div className="community-pass__depth community-pass__depth--far" />
              <div className="community-pass__depth community-pass__depth--near" />
              <div className="community-stage__decrypt">
                <CommunityPassShell actions={actions} />
                <CommunityFloatingQrCard />
                <CommunityCipherPlaceholder />
              </div>
              <div className="community-stage__caption" aria-hidden="true">
                <span>JXUFE — 2026</span>
                <span>STUDENT COMMUNITY</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function CommunityAdaptiveFallback() {
  return (
    <div id="qq-group" className="community-adaptive-fallback">
      <div className="community-adaptive-fallback__enhanced">
        <CommunityEnhancedPlaceholder includeId={false} />
      </div>
      <div className="community-adaptive-fallback__lite">
        <CommunityLitePanel includeId={false} />
      </div>
    </div>
  );
}

export function DeferredCommunityPanel() {
  const containerRef = useRef<HTMLElement>(null);
  const [panel, setPanel] = useState<ComponentType | null>(null);
  const [fallback, setFallback] = useState(false);
  const [nearby, setNearby] = useState(false);
  const effectsMode = useEffectsMode();

  useEffect(() => {
    if (effectsMode !== "enhanced") return;
    const container = containerRef.current;
    if (!container) return;
    const observer = new IntersectionObserver(
      ([entry]) => setNearby(entry?.isIntersecting ?? false),
      { rootMargin: "30% 0px", threshold: 0.01 },
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, [effectsMode]);

  useEffect(() => {
    if (effectsMode !== "enhanced" || !nearby || fallback || panel) return;
    let cancelled = false;

    const load = () => {
      import("@/components/qq-group-panel")
        .then((module) => {
          if (!cancelled) setPanel(() => module.QqGroupPanel);
        })
        .catch(() => {
          if (!cancelled) setFallback(true);
        });
    };

    load();
    return () => {
      cancelled = true;
    };
  }, [effectsMode, fallback, nearby, panel]);

  const Panel = panel;
  if (effectsMode === "pending") return <CommunityAdaptiveFallback />;
  if (Panel) return <Panel />;
  return effectsMode === "enhanced" && !fallback ? (
    <CommunityEnhancedPlaceholder containerRef={containerRef} />
  ) : (
    <CommunityLitePanel containerRef={containerRef} />
  );
}
