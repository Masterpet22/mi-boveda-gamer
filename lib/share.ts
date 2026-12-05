import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit as firestoreLimit,
  orderBy,
  query as firestoreQuery,
  setDoc,
  addDoc,
  deleteDoc,
  serverTimestamp,
  runTransaction,
  where,
  type Firestore,
} from "firebase/firestore";

export interface CommunityReply {
  id: string;
  authorId: string;
  authorName: string;
  authorPhoto?: string;
  content: string;
  createdAt: string;
}

export interface CommunityPost {
  id: string;
  authorId: string;
  authorName: string;
  authorPhoto?: string;
  title: string;
  content: string;
  category: "Pregunta" | "Recomendación" | "Debate" | "Logro";
  gameTitle?: string;
  platform?: string;
  attachmentUrl?: string;
  sharedGame?: {
    id: string;
    title: string;
    platform: string;
    status: string;
    progress: number;
    hours: number;
    rating: number;
    coverUrl?: string;
  };
  createdAt: string;
  likes: number;
  likedBy?: string[];
  replies: CommunityReply[];
}

export interface PublicProfileSettings {
  isPublic: boolean;
  visibilityExplicit: boolean;
  handle: string;
  bio: string;
  hideNotes: boolean;
  hideSessions: boolean;
  hideHours: boolean;
  hideWishlist: boolean;
}

export interface PublicGame {
  id: string;
  title: string;
  platform: string;
  format: string;
  status: string;
  progress: number;
  hours: number;
  priority: string;
  series: string;
  nextGoal: string;
  notes?: string;
  coverUrl: string;
  genre: string;
  developer: string;
  releaseYear: number;
  description: string;
  rating: number;
  startedAt: string;
  finishedAt: string;
  sessions?: { date: string; hours: number; note: string }[];
  updatedAt: string;
}

export interface PublicProfileData {
  userId: string;
  handle: string;
  bio: string;
  isPublic: boolean;
  visibilityExplicit?: boolean;
  updatedAt: string;
  settings: {
    hideNotes: boolean;
    hideSessions: boolean;
    hideHours: boolean;
    hideWishlist: boolean;
  };
  stats: {
    total: number;
    active: number;
    done: number;
    hours: number;
    consoles: { platform: string; count: number }[];
  };
  games: PublicGame[];
}

export const defaultProfileSettings: PublicProfileSettings = {
  isPublic: true,
  visibilityExplicit: false,
  handle: "Gamer",
  bio: "Mi colección de videojuegos y registro de partidas en Mi Bóveda Gamer.",
  hideNotes: true,
  hideSessions: true,
  hideHours: false,
  hideWishlist: false,
};

export function sanitizeGamesForPublic(
  rawGames: Array<PublicGame & { isPrivate?: boolean }>,
  settings: PublicProfileSettings
): { sanitizedGames: PublicGame[]; stats: PublicProfileData["stats"] } {
  // 1. Filter out private games
  let list = rawGames.filter(g => !g.isPrivate);

  // 2. Optionally filter wishlist ("Pendiente de compra")
  if (settings.hideWishlist) {
    list = list.filter(g => g.status !== "Pendiente de compra");
  }

  // 3. Sanitize individual fields based on privacy toggles
  const sanitizedGames: PublicGame[] = list.map(g => {
    const rawCover = typeof g.coverUrl === "string" ? g.coverUrl.trim() : "";
    const safeCoverUrl = rawCover.startsWith("data:") || rawCover.length > 2048 ? "" : rawCover;

    return {
      id: g.id,
      title: g.title,
      platform: g.platform,
      format: g.format,
      status: g.status,
      progress: g.progress,
      hours: settings.hideHours ? 0 : g.hours,
      priority: g.priority,
      series: g.series,
      nextGoal: g.nextGoal,
      notes: settings.hideNotes ? "" : g.notes,
      coverUrl: safeCoverUrl,
      genre: g.genre,
      developer: g.developer,
      releaseYear: g.releaseYear,
      description: g.description,
      rating: g.rating,
      startedAt: g.startedAt,
      finishedAt: g.finishedAt,
      sessions: settings.hideSessions
        ? []
        : (g.sessions ?? []).map(s => ({
            date: s.date,
            hours: settings.hideHours ? 0 : s.hours,
            note: settings.hideNotes ? "" : s.note,
          })),
      updatedAt: g.updatedAt,
    };
  });

  // 4. Compute public stats
  const total = sanitizedGames.length;
  const active = sanitizedGames.filter(g => g.status === "Jugando").length;
  const done = sanitizedGames.filter(g => ["Terminado", "Completado"].includes(g.status)).length;
  const hours = settings.hideHours
    ? 0
    : Math.round(sanitizedGames.reduce((acc, g) => acc + g.hours, 0) * 10) / 10;

  const consoleCounts: Record<string, number> = {};
  for (const g of sanitizedGames) {
    consoleCounts[g.platform] = (consoleCounts[g.platform] ?? 0) + 1;
  }
  const consoles = Object.entries(consoleCounts)
    .map(([platform, count]) => ({ platform, count }))
    .sort((a, b) => b.count - a.count);

  return {
    sanitizedGames,
    stats: { total, active, done, hours, consoles },
  };
}

function buildPublicProfile(
  userId: string,
  settings: PublicProfileSettings,
  rawGames: Array<PublicGame & { isPrivate?: boolean }>
): PublicProfileData {
  const { sanitizedGames, stats } = sanitizeGamesForPublic(rawGames, settings);

  let finalGames = sanitizedGames;

  // Protect Firestore against 1 MiB (1,048,576 bytes) hard document limit
  const estimateSize = (games: PublicGame[]) => {
    return new TextEncoder().encode(
      JSON.stringify({
        userId,
        handle: settings.handle,
        bio: settings.bio,
        isPublic: settings.isPublic,
        settings,
        stats,
        games,
      })
    ).length;
  };

  if (estimateSize(finalGames) > 850000) {
    // 1st mitigation: trim descriptions and remove notes/sessions
    finalGames = finalGames.map(g => ({
      ...g,
      description: g.description ? g.description.slice(0, 180) : "",
      notes: "",
      sessions: [],
    }));
  }

  // 2nd mitigation: if still excessively large, cap games to fit safely under 900KB
  while (finalGames.length > 50 && estimateSize(finalGames) > 900000) {
    finalGames = finalGames.slice(0, Math.floor(finalGames.length * 0.85));
  }

  const payload: PublicProfileData = {
    userId,
    handle: settings.handle.trim() || "Gamer",
    bio: settings.bio.trim(),
    isPublic: settings.isPublic,
    visibilityExplicit: settings.visibilityExplicit,
    updatedAt: new Date().toISOString(),
    settings: {
      hideNotes: settings.hideNotes,
      hideSessions: settings.hideSessions,
      hideHours: settings.hideHours,
      hideWishlist: settings.hideWishlist,
    },
    stats,
    games: finalGames,
  };

  return payload;
}

type ProfileLibrary = Parameters<typeof buildPublicProfile>[2];

function storedProfileSettings(profile: PublicProfileData, fallbackHandle = "Gamer"): PublicProfileSettings {
  return {
    ...defaultProfileSettings,
    ...profile.settings,
    // A stored private choice wins, even for older profiles without the explicit marker.
    isPublic: profile.isPublic === true,
    visibilityExplicit: profile.visibilityExplicit === true,
    handle: profile.handle || fallbackHandle,
    bio: profile.bio || defaultProfileSettings.bio,
  };
}

export async function loadOrCreatePublicProfileSettings(
  db: Firestore,
  userId: string,
  handle: string,
  games: ProfileLibrary
): Promise<PublicProfileSettings> {
  const ref = doc(db, "publicProfiles", userId);
  // The server transaction distinguishes a read error from confirmed absence.
  return runTransaction(db, async transaction => {
    const existing = await transaction.get(ref);
    if (existing.exists()) return storedProfileSettings(existing.data() as PublicProfileData, handle);

    const settings = { ...defaultProfileSettings, visibilityExplicit: true, handle };
    transaction.set(ref, {
      ...buildPublicProfile(userId, settings, games),
      timestamp: serverTimestamp(),
    });
    return settings;
  });
}

export async function syncPublicLibraryToFirestore(
  db: Firestore,
  userId: string,
  games: ProfileLibrary
): Promise<void> {
  const ref = doc(db, "publicProfiles", userId);
  await runTransaction(db, async transaction => {
    const existing = await transaction.get(ref);
    if (!existing.exists()) return;
    const settings = storedProfileSettings(existing.data() as PublicProfileData);
    if (!settings.isPublic) return;
    const { games: publicGames, stats, updatedAt } = buildPublicProfile(userId, settings, games);
    // Refresh only derived library fields; never overwrite visibility or sharing preferences.
    transaction.update(ref, { games: publicGames, stats, updatedAt, timestamp: serverTimestamp() });
  });
}

export async function savePublicProfileToFirestore(
  db: Firestore,
  userId: string,
  settings: PublicProfileSettings,
  rawGames: ProfileLibrary
): Promise<PublicProfileData> {
  const payload = buildPublicProfile(userId, settings, rawGames);
  const ref = doc(db, "publicProfiles", userId);
  await setDoc(ref, {
    ...payload,
    timestamp: serverTimestamp(),
  });

  return payload;
}

export async function fetchPublicProfileFromFirestore(
  db: Firestore,
  userId: string
): Promise<PublicProfileData | null> {
  try {
    const ref = doc(db, "publicProfiles", userId);
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const data = snap.data() as PublicProfileData;
    if (!data.isPublic) return null;
    return data;
  } catch (err) {
    console.error("Error fetching public profile:", err);
    return null;
  }
}

export async function fetchAllPublicProfiles(
  db: Firestore,
  maxResults = 24
): Promise<PublicProfileData[]> {
  try {
    const profilesCol = collection(db, "publicProfiles");
    const q = firestoreQuery(profilesCol, where("isPublic", "==", true), firestoreLimit(maxResults));
    const snap = await getDocs(q);
    return snap.docs
      .map(d => d.data() as PublicProfileData)
      .filter(p => p.isPublic && p.userId && p.handle);
  } catch (err) {
    console.error("Error fetching public profiles list:", err);
    return [];
  }
}

export type FriendshipStatus = "pending" | "accepted";

export interface Friendship {
  id: string;
  memberIds: [string, string];
  requesterId: string;
  recipientId: string;
  requesterName: string;
  recipientName: string;
  status: FriendshipStatus;
  createdAt: string;
  updatedAt: string;
}

function friendshipId(firstUserId: string, secondUserId: string) {
  return [firstUserId, secondUserId].sort().join("__");
}

export async function fetchFriendships(db: Firestore, userId: string): Promise<Friendship[]> {
  const q = firestoreQuery(collection(db, "friendships"), where("memberIds", "array-contains", userId));
  const snapshot = await getDocs(q);
  return snapshot.docs.map(item => ({ ...item.data(), id: item.id } as Friendship));
}

export async function sendFriendRequest(
  db: Firestore,
  requester: { id: string; name: string },
  recipient: { id: string; name: string }
): Promise<Friendship> {
  if (requester.id === recipient.id) throw new Error("same-user");
  const id = friendshipId(requester.id, recipient.id);
  const ref = doc(db, "friendships", id);
  return runTransaction(db, async transaction => {
    const snapshot = await transaction.get(ref);
    const now = new Date().toISOString();
    if (snapshot.exists()) {
      const current = { ...snapshot.data(), id } as Friendship;
      if (current.status === "accepted") throw new Error("already-friends");
      if (current.recipientId === requester.id) {
        const accepted = { ...current, status: "accepted" as const, updatedAt: now };
        transaction.update(ref, { status: "accepted", updatedAt: now, timestamp: serverTimestamp() });
        return accepted;
      }
      throw new Error("request-pending");
    }
    const friendship: Friendship = {
      id,
      memberIds: [requester.id, recipient.id].sort() as [string, string],
      requesterId: requester.id,
      recipientId: recipient.id,
      requesterName: requester.name.trim() || "Gamer",
      recipientName: recipient.name.trim() || "Gamer",
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    transaction.set(ref, { ...friendship, timestamp: serverTimestamp() });
    return friendship;
  });
}

export async function acceptFriendRequest(db: Firestore, friendship: Friendship, userId: string) {
  if (friendship.recipientId !== userId || friendship.status !== "pending") throw new Error("not-recipient");
  const updatedAt = new Date().toISOString();
  await setDoc(doc(db, "friendships", friendship.id), { status: "accepted", updatedAt, timestamp: serverTimestamp() }, { merge: true });
  return { ...friendship, status: "accepted" as const, updatedAt };
}

export async function removeFriendship(db: Firestore, friendshipIdValue: string) {
  await deleteDoc(doc(db, "friendships", friendshipIdValue));
}

export async function fetchCommunityPosts(
  db: Firestore,
  maxResults = 30
): Promise<CommunityPost[]> {
  try {
    const postsCol = collection(db, "communityPosts");
    const q = firestoreQuery(postsCol, orderBy("createdAt", "desc"), firestoreLimit(maxResults));
    const snap = await getDocs(q);
    return snap.docs.map(d => ({ ...d.data(), id: d.id } as CommunityPost));
  } catch (err) {
    console.warn("Error fetching community posts (might need index or fallback):", err);
    try {
      const snap = await getDocs(collection(db, "communityPosts"));
      return snap.docs
        .map(d => ({ ...d.data(), id: d.id } as CommunityPost))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      return [];
    }
  }
}

export async function createCommunityPost(
  db: Firestore,
  post: Omit<CommunityPost, "id" | "likes" | "likedBy" | "replies" | "createdAt">
): Promise<CommunityPost> {
  // Firestore rejects undefined values, including values nested in sharedGame.
  // JSON-safe community data contains only strings, numbers, arrays and objects,
  // so removing missing optional properties here is both safe and predictable.
  const cleanPost = JSON.parse(JSON.stringify(post)) as typeof post;
  const newPost = {
    ...cleanPost,
    likes: 0,
    likedBy: [],
    replies: [],
    createdAt: new Date().toISOString(),
    timestamp: serverTimestamp(),
  };
  const ref = await addDoc(collection(db, "communityPosts"), newPost);
  return { ...newPost, id: ref.id } as CommunityPost;
}

export async function addCommunityReply(
  db: Firestore,
  postId: string,
  currentReplies: CommunityReply[],
  reply: Omit<CommunityReply, "id" | "createdAt">
): Promise<CommunityReply> {
  const newReply: CommunityReply = {
    ...reply,
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };
  const updatedReplies = [...currentReplies, newReply];
  const ref = doc(db, "communityPosts", postId);
  await setDoc(ref, { replies: updatedReplies }, { merge: true });
  return newReply;
}

export async function togglePostLike(
  db: Firestore,
  postId: string,
  userId: string,
  currentLikes: number,
  likedBy: string[] = []
): Promise<{ likes: number; likedBy: string[] }> {
  const hasLiked = likedBy.includes(userId);
  const nextLikedBy = hasLiked ? likedBy.filter(id => id !== userId) : [...likedBy, userId];
  const nextLikes = hasLiked ? Math.max(0, currentLikes - 1) : currentLikes + 1;
  const ref = doc(db, "communityPosts", postId);
  await setDoc(ref, { likes: nextLikes, likedBy: nextLikedBy }, { merge: true });
  return { likes: nextLikes, likedBy: nextLikedBy };
}

export function generateLibrarySummaryMarkdown(
  handle: string,
  stats: PublicProfileData["stats"],
  games: PublicGame[],
  shareUrl?: string
): string {
  const playing = games.filter(g => g.status === "Jugando");
  const completed = games.filter(g => ["Terminado", "Completado"].includes(g.status));

  let md = `### 🎮 Bóveda Gamer de ${handle}\n\n`;
  md += `**Resumen de la colección:**\n`;
  md += `- 📚 **Total de juegos:** ${stats.total}\n`;
  md += `- 🕹️ **Jugando actualmente:** ${stats.active}\n`;
  md += `- 🏆 **Terminados/Completados:** ${stats.done}\n`;
  if (stats.hours > 0) {
    md += `- ⏱️ **Horas registradas:** ${stats.hours} h\n`;
  }

  if (playing.length > 0) {
    md += `\n**Partidas activas:**\n`;
    for (const g of playing.slice(0, 5)) {
      md += `- **${g.title}** (${g.platform}) — ${g.progress}%\n`;
    }
  }

  if (completed.length > 0) {
    md += `\n**Últimos terminados:**\n`;
    for (const g of completed.slice(0, 5)) {
      const rating = g.rating > 0 ? ` ⭐ ${g.rating}/10` : "";
      md += `- **${g.title}** (${g.platform})${rating}\n`;
    }
  }

  if (stats.consoles.length > 0) {
    md += `\n**Plataformas:** ` + stats.consoles.map(c => `${c.platform} (${c.count})`).join(" · ") + `\n`;
  }

  if (shareUrl) {
    md += `\n🔗 *Explora la colección completa en*: ${shareUrl}\n`;
  }

  return md;
}

export function generateLibrarySummaryText(
  handle: string,
  stats: PublicProfileData["stats"],
  games: PublicGame[],
  shareUrl?: string
): string {
  const playing = games.filter(g => g.status === "Jugando");
  let text = `🎮 Mi Bóveda Gamer — ${handle}\n`;
  text += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`;
  text += `📚 ${stats.total} juegos | 🕹️ ${stats.active} jugando | 🏆 ${stats.done} terminados`;
  if (stats.hours > 0) text += ` | ⏱️ ${stats.hours}h`;
  text += `\n\n`;

  if (playing.length > 0) {
    text += `Partidas en curso:\n`;
    for (const g of playing.slice(0, 5)) {
      text += `• ${g.title} [${g.platform}] (${g.progress}%)\n`;
    }
    text += `\n`;
  }

  if (shareUrl) {
    text += `Ver colección interactiva: ${shareUrl}\n`;
  }

  return text.trim();
}
