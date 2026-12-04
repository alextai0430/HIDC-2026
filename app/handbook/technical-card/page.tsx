"use client";

import { useEffect, useState } from "react";
import { api, supabase } from "@/lib/supabase";

export default function TechnicalCardPage() {
  const [html, setHtml] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    let requestId = 0;
    const refresh = async () => {
      const id = ++requestId;
      try {
        const { handbooks } = await api<{ handbooks: { key: string; html?: string }[] }>("handbooks");
        const card = handbooks.find(item => item.key === "technical-card")?.html;
        if (!card) throw new Error("This account does not have access to the Technical Judge Card.");
        if (!active || id !== requestId) return;
        const theme = new URLSearchParams(window.location.search).get("theme");
        setHtml(theme === "dark" || theme === "light" ? card.replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`) : card);
        setError("");
      } catch (err) {
        if (!active || id !== requestId) return;
        setHtml("");
        setError((err as Error).message);
      }
    };
    void refresh();
    const auth = supabase?.auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") {
        ++requestId;
        setHtml("");
        setError("Sign in to view the Technical Judge Card.");
      }
    });
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      auth?.data.subscription.unsubscribe();
      window.removeEventListener("focus", refresh);
    };
  }, []);

  if (!html) return <main className="workspace">
    <section className="panel handbook-message" role={error ? "alert" : "status"}>
      <p>{error || "Loading the Technical Judge Card…"}</p>
      <a href="/">Return to HIDC Judge Console</a>
    </section>
  </main>;

  return <iframe title="HIDC Technical Judge Card" srcDoc={html} sandbox="allow-scripts" style={{ display: "block", width: "100%", height: "100dvh", border: 0 }} />;
}
