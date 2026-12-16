import type { Metadata } from "next";
import { Nav } from "@/components/site/Nav";
import { Silk } from "@/components/site/Silk";
import { Footer } from "@/components/site/Footer";

export const metadata: Metadata = { title: "404: This page could not be found." };

export default function NotFound() {
  return (
    <>
      <Nav />
      <main>
        <section className="hero--fill hero--auth">
          <Silk staticImage />
          <div className="wrap">
            <div className="form auth-card">
              <div className="auth-card__head">
                <h1>404</h1>
                <p>This page could not be found.</p>
              </div>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
