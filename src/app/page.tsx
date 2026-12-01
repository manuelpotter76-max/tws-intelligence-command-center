import { redirect } from "next/navigation";

// Email sign-in links may land on the site root with ?code=; hand them to the
// callback. Everyone else goes to the app (which sends them to /login if needed).
export default async function Home({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const { code } = await searchParams;
  if (code) redirect(`/auth/callback?code=${encodeURIComponent(code)}`);
  redirect("/app");
}
