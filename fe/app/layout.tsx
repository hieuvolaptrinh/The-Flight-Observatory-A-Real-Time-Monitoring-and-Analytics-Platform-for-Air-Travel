import type { Metadata } from "next";
import { Be_Vietnam_Pro } from "next/font/google";
import "./globals.css";

const beVietnamPro = Be_Vietnam_Pro({
  subsets: ["latin", "vietnamese"],
  weight: ["300", "400", "500", "600", "700", "800"],
  variable: "--font-be-vietnam-pro",
});

export const metadata: Metadata = {
  title: "FlightLens · Giám sát Radar, Phân cụm K-Means & Dự báo Chuyến bay",
  description: "Hệ thống quan sát không lưu thời gian thực, phân cụm sân bay K-Means và dự báo độ trễ chuyến bay Hoa Kỳ.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="vi" className={beVietnamPro.variable}>
      <body>{children}</body>
    </html>
  );
}
