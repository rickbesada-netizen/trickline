// Test mode: fake numbers so TrickLine can be tried without a Twilio account.
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join("");
export const sid = (p: string) => p + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");

const CITIES: Record<string, string[]> = {
  AU: ["Sydney", "Melbourne", "Brisbane", "Perth", "Adelaide", "Canberra", "Gold Coast"],
  US: ["New York", "Los Angeles", "Chicago", "Austin", "Miami", "Seattle"],
  GB: ["London", "Manchester", "Birmingham", "Leeds"],
};
function fake(country: string, type: string, areaCode?: string) {
  switch (country) {
    case "AU":
      return type === "local" ? `+61${areaCode || ["2", "3", "7", "8"][Math.floor(Math.random() * 4)]}${digits(8)}` : `+614${digits(8)}`;
    case "GB":
      return type === "local" ? `+44${areaCode || "20"}${digits(8)}` : `+447${digits(9)}`;
    default: {
      const ac = areaCode || ["212", "310", "512", "305", "206"][Math.floor(Math.random() * 5)];
      return `+1${ac}${2 + Math.floor(Math.random() * 8)}${digits(6)}`;
    }
  }
}
export function searchAvailable(o: { country?: string; type?: string; areaCode?: string; contains?: string; limit?: number }) {
  const country = o.country || "AU", type = o.type || "mobile", limit = o.limit || 12;
  const cities = CITIES[country] || CITIES.US;
  const out: any[] = [];
  for (let guard = 0; out.length < limit && guard < 500; guard++) {
    let e164 = fake(country, type, o.areaCode);
    const c = String(o.contains || "").replace(/\D/g, "");
    if (c) e164 = e164.slice(0, e164.length - c.length) + c;
    if (!out.some((n) => n.e164 === e164)) {
      out.push({ e164, country, type, locality: type === "mobile" ? "Mobile" : cities[Math.floor(Math.random() * cities.length)],
        costMonthlyCents: country === "AU" ? (type === "mobile" ? 1300 : 450) : 180 });
    }
  }
  return out;
}
