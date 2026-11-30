import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, getAdminUserIds } from "@/lib/auth";
import { createCommunityPost, getCommunityPosts, getTags, getUserTiers, getCommunityKings, getCommunityRepostInfo, mapTag, toNumber, QUIZ_MAX_QUESTIONS_PER_POST, QUIZ_MAX_POSTS_PER_DAY, type CommunityTier, type CommunityKings, type CommunityRepostInfo } from "@/lib/community";

function mapPost(
  post: Awaited<ReturnType<typeof getCommunityPosts>>[number],
  tiers: Record<string, CommunityTier>,
  adminIds: Set<string>,
  kings: CommunityKings,
  repost: CommunityRepostInfo
) {
  return {
    id: post.id,
    userId: post.user_id,
    nickname: post.nickname || "익명",
    avatar: post.user_id && post.has_avatar ? `/api/community/avatar/${post.user_id}` : null,
    authorTier: post.user_id ? tiers[post.user_id] ?? "iron" : "iron",
    authorIsAdmin: post.user_id ? adminIds.has(post.user_id) : false,
    authorIsAnswerKing: post.user_id ? kings.answer.has(post.user_id) : false,
    authorIsPickKing: post.user_id ? kings.pick.has(post.user_id) : false,
    repostCount: repost.counts[post.id] ?? 0,
    myReposted: repost.mine.has(post.id),
    groupId: post.group_id,
    groupName: post.group_name,
    groupSlug: post.group_slug,
    title: post.title,
    content: post.content,
    type: post.type,
    poll: post.poll ?? null,
    quiz: post.quiz ?? null,
    topComment: post.topComment ?? null,
    myReaction: post.myReaction ?? null,
    likers: post.likers ?? [],
    isBlinded: post.is_blinded,
    isActive: post.is_active,
    createdAt: post.created_at,
    updatedAt: post.updated_at,
    viewCount: toNumber(post.view_count),
    likeCount: toNumber(post.like_count),
    commentCount: toNumber(post.comment_count),
    imageUrls: post.images.map((image) => image.image_url),
    tags: post.tags.map(mapTag),
  };
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    // 차단한 사용자의 글을 목록에서 빼려면 보는 사람이 누구인지 알아야 한다.
    const viewer = await getCurrentUser();
    const viewerId = viewer?.id ?? null;
    // 주간 인기글: 최근 7일 글을 인기 점수순으로 상위 10개.
    if (searchParams.get("popular") === "week") {
      // 최근 7일에 글이 없으면(조용한 주) 섹션이 통째로 사라지고 그 안의 '내가 쓴 글·댓글' 탭도 같이 숨는다.
      // 그래서 7일 → 30일 → 전체 순으로 넓혀 가며 첫 결과가 있는 범위를 쓴다.
      let popular: Awaited<ReturnType<typeof getCommunityPosts>> = [];
      for (const windowDays of [7, 30, undefined]) {
        popular = await getCommunityPosts({
          activeOnly: true,
          sort: "popular",
          windowDays,
          limit: 5,
          viewerId,
        });
        if (popular.length > 0) break;
      }
      const popAuthorIds = popular.map((p) => p.user_id);
      const [popTiers, popAdmins, popKings, popRepost] = await Promise.all([
        getUserTiers(popAuthorIds),
        getAdminUserIds(popAuthorIds),
        getCommunityKings(popAuthorIds),
        getCommunityRepostInfo(popular.map((p) => p.id), viewerId),
      ]);
      return NextResponse.json({ posts: popular.map((p) => mapPost(p, popTiers, popAdmins, popKings, popRepost)) });
    }
    // 첫 화면용으로 앞쪽 N개만 먼저 받을 수 있다(?limit=20). 클라이언트는 이걸로 먼저 그리고 전체는 뒤이어 받는다.
    const limitRaw = Number(searchParams.get("limit"));
    const posts = await getCommunityPosts({
      activeOnly: true,
      groupId: searchParams.get("groupId"),
      tagId: searchParams.get("tagId"),
      query: searchParams.get("q"),
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
      viewerId,
    });
    const authorIds = posts.map((p) => p.user_id);
    // 서로 이어지지 않는 조회라 한꺼번에 보낸다.
    const [tiers, adminIds, kings, repost] = await Promise.all([
      getUserTiers(authorIds),
      getAdminUserIds(authorIds),
      getCommunityKings(authorIds),
      getCommunityRepostInfo(posts.map((p) => p.id), viewerId),
    ]);
    return NextResponse.json({ posts: posts.map((p) => mapPost(p, tiers, adminIds, kings, repost)) });
  } catch (error) {
    console.error("Community posts GET error:", error);
    return NextResponse.json({ error: "게시글을 불러오지 못했습니다." }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
    }

    const body = await request.json();
    const groupId = String(body.groupId || "");
    const title = String(body.title || "").trim();
    const content = String(body.content || "").trim();
    const requestedTagIds: string[] = Array.isArray(body.tagIds)
      ? body.tagIds.map((tagId: unknown) => String(tagId))
      : [];
    const imageUrls: string[] = Array.isArray(body.imageUrls)
      ? body.imageUrls
          .map((imageUrl: unknown) => String(imageUrl || "").trim())
          .filter((imageUrl: string) => /^https?:\/\//.test(imageUrl))
          .slice(0, 5)
      : [];
    const isBlinded = body.isBlinded === true;
    const type = body.type === "poll" ? "poll" : body.type === "quiz" ? "quiz" : "normal";
    // OX 퀴즈 문제들 — { text, answer(O=true) } 최대 QUIZ_MAX_QUESTIONS_PER_POST 개
    const quizItems: { text: string; answer: boolean }[] =
      type === "quiz" && Array.isArray(body.quizItems)
        ? body.quizItems
            .map((q: unknown) => {
              const item = (q || {}) as { text?: unknown; answer?: unknown };
              return { text: String(item.text || "").trim(), answer: item.answer === true || item.answer === "O" };
            })
            .filter((q: { text: string }) => q.text.length > 0)
            .slice(0, QUIZ_MAX_QUESTIONS_PER_POST)
        : [];
    const pollOptions: string[] =
      type === "poll" && Array.isArray(body.pollOptions)
        ? body.pollOptions
            .map((opt: unknown) => String(opt || "").trim())
            .filter((opt: string) => opt.length > 0)
            .slice(0, 4)
        : [];

    if (!groupId || !title || !content) {
      return NextResponse.json({ error: "카테고리, 제목, 내용을 입력해주세요." }, { status: 400 });
    }
    if (type === "poll" && pollOptions.length < 2) {
      return NextResponse.json({ error: "투표는 항목을 2개 이상 입력해주세요." }, { status: 400 });
    }
    if (type === "quiz" && quizItems.length === 0) {
      return NextResponse.json({ error: "OX 퀴즈는 문제를 1개 이상 입력해주세요." }, { status: 400 });
    }

    const activeTags = await getTags({ groupId, activeOnly: true });
    const activeTagIds = new Set(activeTags.map((tag) => tag.id));
    const tagIds = requestedTagIds.filter((tagId) => activeTagIds.has(tagId));

    const id = await createCommunityPost({
      userId: user.id,
      groupId,
      title,
      content,
      tagIds,
      imageUrls,
      isBlinded,
      type,
      pollOptions,
      quizItems,
    });

    return NextResponse.json({ id }, { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message === "CommunityQuizDailyLimit") {
      return NextResponse.json(
        { error: `OX 퀴즈는 하루에 ${QUIZ_MAX_POSTS_PER_DAY}개까지 올릴 수 있어요. 내일 다시 올려주세요.` },
        { status: 429 }
      );
    }
    console.error("Community posts POST error:", error);
    return NextResponse.json({ error: "게시글을 저장하지 못했습니다." }, { status: 500 });
  }
}
