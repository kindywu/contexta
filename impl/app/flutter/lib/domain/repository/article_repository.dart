import '../model/article.dart';
import '../model/article_batch.dart';
import '../model/daily_learning_info.dart';
import '../model/tts_voice.dart';

/// 文章仓储接口（对齐 Kotlin ArticleRepository.kt 保留方法；2026-08-13
/// 计划 B Task 6 移除本地生成管道后，删去全部生成/告警方法——CAS 认领、
/// 完成/失败标记、pipeline 阻塞、错误流水账、孤儿修复、启动恢复等）。
abstract interface class ArticleRepository {
  /// 观察批次内文章列表（drift watch，首页/阅读页列表流）。
  Stream<List<Article>> observeArticles(int batchId);

  /// 单篇文章（含段落）。
  Future<Article?> getArticle(int articleId);

  /// 按难度与生成日期查找批次（防止同一天对同难度重复创建）。
  Future<ArticleBatch?> getBatchByDifficultyAndDate(
      String difficulty, String date);

  /// 查找下一个可用的 READY 批次：
  /// - [afterDate] 为 null 返回最早的 READY（首次使用）
  /// - 否则返回 generated_on 严格晚于 [afterDate] 且未被 daily_learning 引用的批次
  Future<ArticleBatch?> findNextReadyBatch(String difficulty, String? afterDate);

  /// 指定阅读日期已分配的批次。
  Future<ArticleBatch?> getAssignedBatchForDate(String readDate);

  /// 分页读取阅读记录（含关联批次），按 `learning_date` 降序（最新在前）。
  ///
  /// [beforeDate] 为 null 时从最新一条开始；非空时只返回**严格早于**它的
  /// 记录（keyset 分页游标：传上一页最后一条的 learningDate，游标当天不重复）。
  /// 返回至多 [limit] 条，不到 [limit] 条即表示到底。
  ///
  /// 首页文章流按天分页加载用：判断「还有更多」由调用方传 `limit + 1` 取回后
  /// 看是否多出一条 —— 避免额外的 COUNT 查询。
  Future<List<DailyLearningInfo>> getDailyLearningInfosPage({
    String? beforeDate,
    required int limit,
  });

  /// 将批次分配给今天（插入 daily_learning）。
  /// 返回是否成功插入（今天已有记录返回 false）。
  Future<bool> assignBatchForToday(
      int batchId, String refBatchDate, int dailyCount);

  /// 读取指定批次内的文章（用于判断今日分配指向的批次是否为空）。
  Future<List<Article>> getArticlesForBatch(int batchId);

  /// 改绑今日分配指向的批次（仅当旧批次无文章时自愈，保留阅读进度）。
  Future<bool> reassignTodayBatch(
      int batchId, String refBatchDate, int dailyCount);

  /// 累加阅读秒数。
  Future<void> addReadSeconds(int articleId, int deltaSeconds);

  /// 累计 >= 120 秒且未标记时回写 read_completed_at。
  Future<void> tryMarkReadCompleted(int articleId);

  /// 无条件标记阅读完成（幂等）。
  Future<void> forceMarkReadCompleted(int articleId);

  /// 回写本篇的朗读音色（随机模式下首次朗读时分配；写后该文章一直用它）。
  Future<void> setArticleTtsVoice(int articleId, TtsVoice voice);
}
