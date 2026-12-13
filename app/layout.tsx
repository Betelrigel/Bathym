import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Bathym — Maritime Intelligence",
  description: "Safe routes, bathymetry gaps and choke-point analysis, in the browser and over MCP.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
