/**
 * SubmitService.gs
 * VisitLanding — submit
 *
 * 흐름:
 *   1) action=submit.full (권장) 또는 submit → _검증로그
 *   2) action=submit.postProcess → 접수관리 저장 → 알림톡
 *      (동일내용 연타만 알림 스킵. 행동/광고신호 검수 없음)
 */

var DUPLICATE_WINDOW_MS = 2 * 60 * 60 * 1000; // 기본 120분, 현장별 설정 우선
var VERIFICATION_STATUS_PENDING = '검수중';

/**
 * POST action=submit
 * 필드·현장 확인 후 _검증로그에만 기록.
 * Netlify fast-ack 시 params.submissionId / submittedAt 을 그대로 사용.
 */
function handleSubmit(params) {
  var prepared = prepareSubmitContext_(params);
  var siteCode = prepared.siteCode;
  var validated = prepared.validated;
  var incomingId = String(params.submissionId || '').trim();
  /**
   * 첫 접수(Netlify가 방금 만든 ID, 또는 ID 없이 진입)는 조회 없이 적재.
   * 같은 ID가 다시 들어올 때만 맨 아래 최근 행을 본다.
   */
  var firstSubmit =
    params.firstSubmit === true ||
    params.firstSubmit === 'true' ||
    !incomingId;
  if (params.firstSubmit !== undefined) delete params.firstSubmit;
  var submissionId = incomingId || Utilities.getUuid();
  var submittedAt = params.submittedAt ? new Date(params.submittedAt) : new Date();
  if (isNaN(submittedAt.getTime())) submittedAt = new Date();
  var elapsed = computeElapsedSeconds_(params);

  /**
   * 재시도 idempotent — 이미 검수중/최종 상태면 토큰 재검증·행 추가 없이 반환.
   * (재시도가 토큰차단 행을 쌓으면 postProcess 가 최신 상태만 보고 스킵되던 버그 방지)
   */
  var existingStatus = firstSubmit
    ? ''
    : getRecentVerificationLogStatusBySubmissionId_(submissionId);
  if (existingStatus === VERIFICATION_STATUS_PENDING || existingStatus === '검수중') {
    writeLog_('SUBMIT_IDEMPOTENT', siteCode, '접수ID=' + submissionId + ', 기존=검수중');
    return {
      submissionId: submissionId,
      submittedAt: submittedAt.toISOString(),
      savedToVerificationLog: true,
      needsPostProcess: true,
      notificationQueued: true,
      allowConversion: false,
      savedToSubmissions: false,
      includeInLiveFeed: false,
      notificationSent: false,
      validationStatus: existingStatus,
      alreadyLogged: true
    };
  }
  if (existingStatus) {
    writeLog_(
      'SUBMIT_IDEMPOTENT',
      siteCode,
      '접수ID=' + submissionId + ', 기존=' + existingStatus
    );
    return {
      submissionId: submissionId,
      submittedAt: submittedAt.toISOString(),
      savedToVerificationLog: true,
      needsPostProcess: false,
      notificationQueued: false,
      allowConversion: false,
      savedToSubmissions: false,
      includeInLiveFeed: false,
      notificationSent: false,
      validationStatus: existingStatus,
      alreadyLogged: true
    };
  }

  /** 저비용 게이트 — 실패해도 _검증로그는 남기고 성공 UI (접수자 미노출) */
  var earlyStatus = '';
  var earlyReasons = '';
  var needsPostProcess = true;

  if (String(params.company || '').trim()) {
    earlyStatus = '허니팟차단';
    earlyReasons = 'honeypot';
    needsPostProcess = false;
  } else if (!consumeFormToken_(params.formToken, siteCode)) {
    earlyStatus = '토큰차단';
    earlyReasons = 'invalid_token';
    needsPostProcess = false;
  }

  appendVerificationLogRow_(
    buildVerificationLogRow_({
      submissionId: submissionId,
      siteCode: siteCode,
      submittedAt: submittedAt,
      validated: validated,
      rawParams: params,
      validationStatus: earlyStatus || VERIFICATION_STATUS_PENDING,
      suspicionReasons: earlyReasons,
      allowConversion: false,
      elapsedSeconds: elapsed
    })
  );

  /**
   * 적재가 끝나면 바로 성공 응답.
   * 시스템로그는 응답을 막지 않도록 postProcess 쪽에서 남긴다.
   */
  return {
    submissionId: submissionId,
    submittedAt: submittedAt.toISOString(),
    savedToVerificationLog: true,
    needsPostProcess: needsPostProcess,
    /**
     * 구 Netlify(after → notify.flush) 호환.
     * flush 가 검수중 _검증로그를 postProcess 합니다.
     */
    notificationQueued: needsPostProcess,
    allowConversion: false,
    savedToSubmissions: false,
    includeInLiveFeed: false,
    notificationSent: false,
    validationStatus: earlyStatus || VERIFICATION_STATUS_PENDING
  };
}

/**
 * POST action=submit.full
 * Stage A: _검증로그 → 접수관리 (시트 우선). 카톡은 Netlify after Stage B.
 * params._deferNotify !== false 이면 알림 생략(기본 연기).
 */
function handleSubmitFull(params) {
  var submitResult = handleSubmit(params);
  if (!submitResult || submitResult.needsPostProcess !== true) {
    return submitResult;
  }
  var postParams = {};
  var keys = Object.keys(params || {});
  for (var i = 0; i < keys.length; i++) {
    postParams[keys[i]] = params[keys[i]];
  }
  postParams.submissionId = submitResult.submissionId;
  postParams.submittedAt = submitResult.submittedAt;
  postParams._skipPendingFlush = true;
  /** 기본: 시트만. 카톡은 Stage B */
  if (params && params._deferNotify === false) {
    postParams._skipNotify = false;
  } else {
    postParams._skipNotify = true;
  }
  var postResult = handleSubmitPostProcess(postParams);
  var shouldNotify = postResult && postResult.shouldNotify === true;
  var notificationSent = postResult && postResult.notificationSent === true;
  return {
    submissionId: submitResult.submissionId,
    submittedAt: submitResult.submittedAt,
    savedToVerificationLog: true,
    needsPostProcess: false,
    notificationQueued: shouldNotify && !notificationSent,
    needsNotifyStageB: shouldNotify && !notificationSent,
    allowConversion:
      postResult && postResult.allowConversion === true
        ? true
        : submitResult.allowConversion === true,
    savedToSubmissions:
      postResult && postResult.savedToSubmissions === true,
    includeInLiveFeed:
      postResult && postResult.includeInLiveFeed === true,
    notificationSent: notificationSent,
    validationStatus:
      (postResult && postResult.validationStatus) ||
      submitResult.validationStatus,
    shouldNotify: shouldNotify,
    mirrored: postResult && postResult.mirrored === true,
    alreadyLogged: submitResult.alreadyLogged === true
  };
}

/**
 * POST action=submit.postProcess
 * _검증로그 이후: 접수관리 → 알림톡
 *
 * Netlify/warm/flush 가 동시에 같은 submissionId 를 치면
 * 카톡·접수관리가 N번 나가던 문제 → ScriptLock + 접수ID 존재 체크로 1회만.
 */
function handleSubmitPostProcess(params) {
  var submissionId = String(params.submissionId || '').trim();
  if (!submissionId) {
    throw createAppError_('VALIDATION_ERROR', 'submissionId는 필수입니다');
  }

  /** 성공 응답 이후에 남긴다. 재시도 postProcess 에서는 한 번만. */
  try {
    var loggedKey = 'slog:' + submissionId;
    var logCache = CacheService.getScriptCache();
    if (!logCache.get(loggedKey)) {
      logCache.put(loggedKey, '1', 21600);
      writeLog_(
        'SUBMIT_LOGGED',
        normalizeSiteCode_(params.siteCode) || '',
        '접수ID=' + submissionId + ', 상태=검수중'
      );
    }
  } catch (logErr) {}

  /** 수기 전달 등으로 제외된 접수는 알림·접수관리 자동 처리 안 함 */
  if (
    typeof KNOWN_EXCLUDED_SUBMISSION_IDS !== 'undefined' &&
    KNOWN_EXCLUDED_SUBMISSION_IDS[submissionId]
  ) {
    return {
      submissionId: submissionId,
      alreadyProcessed: true,
      validationStatus: '수기처리제외',
      notificationSent: false,
      savedToSubmissions: false,
      excluded: true
    };
  }

  var lock = LockService.getScriptLock();
  var gotLock = false;
  try {
    gotLock = lock.tryLock(30000);
  } catch (lockErr) {
    gotLock = false;
  }
  if (!gotLock) {
    writeLog_('POSTPROCESS_LOCK_BUSY', '', '접수ID=' + submissionId);
    return {
      submissionId: submissionId,
      alreadyProcessed: true,
      validationStatus: 'lock_busy',
      notificationSent: false,
      savedToSubmissions: false
    };
  }

  var result;
  try {
    result = runSubmitPostProcessLocked_(params, submissionId);
  } finally {
    try {
      lock.releaseLock();
    } catch (releaseErr) {}
  }

  /** 락 밖에서 다른 검수중 flush — 중첩 lock 방지 */
  if (result && params._skipPendingFlush !== true) {
    try {
      processPendingVerificationLogs_(3);
    } catch (flushErr) {
      writeLog_(
        'POSTPROCESS_PENDING_FAIL',
        '',
        'afterSelfFlush ' + (flushErr.message || String(flushErr))
      );
    }
  }

  return result;
}

function postProcessDoneCacheKey_(submissionId) {
  return 'ppdone:' + String(submissionId || '').trim();
}

function markPostProcessDone_(submissionId) {
  try {
    CacheService.getScriptCache().put(
      postProcessDoneCacheKey_(submissionId),
      '1',
      21600
    );
  } catch (e) {}
}

function isPostProcessDoneCached_(submissionId) {
  try {
    return CacheService.getScriptCache().get(postProcessDoneCacheKey_(submissionId)) === '1';
  } catch (e) {
    return false;
  }
}

function submissionIdExistsInSubmissions_(submissionId) {
  var id = String(submissionId || '').trim();
  if (!id) return false;
  var set = loadSubmissionIdSet_();
  return set[id] === true;
}

function isNotifyExpectedStatus_(status) {
  var s = String(status || '').trim();
  return (
    s === '정상접수' ||
    s === '빠른접수' ||
    s === '허수의심' ||
    s === '광고신호없음' ||
    s === '중복접수'
  );
}

function runSubmitPostProcessLocked_(params, submissionId) {
  /**
   * 접수관리에 이미 있으면 기본은 종료.
   * Stage B(_notifyOnly)는 시트 저장 후 카톡만 보내므로 통과.
   */
  if (
    submissionIdExistsInSubmissions_(submissionId) &&
    params._notifyOnly !== true
  ) {
    markPostProcessDone_(submissionId);
    writeLog_('POSTPROCESS_SKIP_EXISTS', '', '접수ID=' + submissionId);
    return {
      submissionId: submissionId,
      alreadyProcessed: true,
      validationStatus: 'already_in_submissions',
      notificationSent: false,
      savedToSubmissions: true
    };
  }

  /**
   * done 캐시만 있고 접수관리에 없으면 캐시 오인 → 무시하고 복구 진행
   * (알림 실패 후 done 찍히던 옛 경로 대비)
   */
  if (isPostProcessDoneCached_(submissionId)) {
    writeLog_('POSTPROCESS_DONE_CACHE_IGNORE', '', '접수ID=' + submissionId);
  }

  var existingStatus = getVerificationLogStatusBySubmissionId_(submissionId);
  /**
   * 이미 최종 상태여도 접수관리에 없으면 알림·저장 복구 진행.
   * (상태만 바뀌고 카톡/접수가 빠진 경우)
   * 차단·허니팟 등 알림 비대상은 스킵.
   */
  if (
    existingStatus &&
    existingStatus !== VERIFICATION_STATUS_PENDING &&
    existingStatus !== '검수중' &&
    !isNotifyExpectedStatus_(existingStatus)
  ) {
    markPostProcessDone_(submissionId);
    return {
      submissionId: submissionId,
      alreadyProcessed: true,
      validationStatus: existingStatus,
      notificationSent: false,
      savedToSubmissions: false
    };
  }

  var prepared = prepareSubmitContext_(params);
  var siteCode = prepared.siteCode;
  var siteRow = prepared.siteRow;
  var validated = prepared.validated;
  var submittedAt = params.submittedAt ? new Date(params.submittedAt) : new Date();
  if (isNaN(submittedAt.getTime())) submittedAt = new Date();

  var validation = classifySubmission_(params, validated, siteCode, {
    skipTokenConsume: true,
    skipHoneypot: true,
    submissionId: submissionId
  });
  var longStaySeconds =
    Number(
      SUBMIT_VALIDATION_CONFIG &&
        SUBMIT_VALIDATION_CONFIG.LONG_STAY_MARK_SECONDS
    ) || 1800;
  if (
    validation.elapsedSeconds != null &&
    validation.elapsedSeconds >= longStaySeconds
  ) {
    var existingReasons = String(validation.suspicionReasons || '').trim();
    var longStayReason = '체류30분이상';
    if (existingReasons.indexOf(longStayReason) < 0) {
      validation.suspicionReasons = existingReasons
        ? existingReasons + ',' + longStayReason
        : longStayReason;
    }
  }

  /** 상태를 먼저 확정 → 동시 flush 가 같은 건을 다시 집지 않게 */
  updateVerificationLogBySubmissionId_(submissionId, {
    '검증상태': validation.validationStatus,
    '의심사유': validation.suspicionReasons || '',
    '네이버전환대상여부': validation.allowConversion ? 'Y' : 'N',
    'elapsed_seconds':
      validation.elapsedSeconds != null ? validation.elapsedSeconds : '',
    '정규화연락처': validated.phone || ''
  });

  /**
   * 동일내용 claim — ScriptLock 아래 첫 건만 통과, 연타는 중복(카톡X).
   */
  if (validation.shouldNotify === true) {
    markIdenticalSubmissionCache_(
      siteCode,
      validated,
      (SUBMIT_VALIDATION_CONFIG &&
        SUBMIT_VALIDATION_CONFIG.DUPLICATE_PHONE_TTL_SECONDS) ||
        86400,
      submissionId
    );
  }

  var notificationSent = false;
  var savedToSubmissions = false;
  var mirrored = false;

  var skipNotify = params._skipNotify === true;
  var notifyOnly = params._notifyOnly === true;

  if (validation.shouldNotify === true) {
    /** Stage A: 시트(접수관리) 먼저 */
    if (!notifyOnly) {
      if (submissionIdExistsInSubmissions_(submissionId)) {
        savedToSubmissions = true;
        writeLog_('POSTPROCESS_SKIP_DUP_APPEND', siteCode, '접수ID=' + submissionId);
      } else {
        appendSubmissionRow_(
          siteRow,
          validated,
          submissionId,
          submittedAt,
          params,
          {
            validationStatus: validation.validationStatus,
            suspicionReasons: validation.suspicionReasons,
            skipMirror: false
          }
        );
        savedToSubmissions = true;
        mirrored = true;
      }
    } else {
      savedToSubmissions = submissionIdExistsInSubmissions_(submissionId);
    }

    /** Stage B: 카톡 (완료 UI 응답 이후 Netlify after 에서 호출) */
    if (!skipNotify) {
      var notificationResult = notifyManagerOnSubmission_(
        siteRow,
        validated,
        params
      );
      notificationSent =
        notificationResult && notificationResult.success === true;

      if (!notificationSent) {
        try {
          Utilities.sleep(400);
        } catch (sleepErr) {}
        notificationResult = notifyManagerOnSubmission_(
          siteRow,
          validated,
          params
        );
        notificationSent =
          notificationResult && notificationResult.success === true;
        if (notificationSent) {
          writeLog_('NOTIFICATION_RETRY_OK', siteCode, '접수ID=' + submissionId);
        } else {
          writeLog_('SUBMIT_POST_NOTIFY_FAIL', siteCode, '접수ID=' + submissionId);
        }
      }
    }
  }

  /**
   * 시트만 끝난 Stage A(_skipNotify)는 done 미표시 → Stage B notifyOnly 가능.
   * 알림까지 끝났거나 알림 비대상이면 done.
   */
  if (validation.shouldNotify !== true) {
    markPostProcessDone_(submissionId);
  } else if (!skipNotify && (notificationSent || savedToSubmissions)) {
    markPostProcessDone_(submissionId);
  } else if (skipNotify && savedToSubmissions) {
    writeLog_('SUBMIT_SHEET_OK_DEFER_NOTIFY', siteCode, '접수ID=' + submissionId);
  }

  writeLog_(
    notificationSent ? 'SUBMIT_POST_OK' : 'SUBMIT_POST_SKIP',
    siteCode,
    '접수ID=' +
      submissionId +
      ', 상태=' +
      validation.validationStatus +
      ', 알림=' +
      (notificationSent ? 'OK' : 'NO') +
      ', 접수관리=' +
      (savedToSubmissions ? 'Y' : 'N')
  );

  return {
    submissionId: submissionId,
    validationStatus: validation.validationStatus,
    allowConversion: validation.allowConversion === true,
    shouldNotify: validation.shouldNotify === true,
    notificationSent: notificationSent,
    savedToSubmissions: savedToSubmissions,
    includeInLiveFeed: savedToSubmissions,
    mirrored: mirrored
  };
}

function prepareSubmitContext_(params) {
  var siteCode = normalizeSiteCode_(params.siteCode);
  if (!siteCode) {
    throw createAppError_('VALIDATION_ERROR', 'siteCode는 필수입니다');
  }

  if (params.isVirtual === true || params.isVirtual === 'true') {
    throw createAppError_('VALIDATION_ERROR', '가상 접수는 저장할 수 없습니다');
  }
  if (String(params.source || '').trim() === 'live_feed_virtual') {
    throw createAppError_('VALIDATION_ERROR', '가상 접수는 저장할 수 없습니다');
  }

  var siteRow = findSiteByCode_(siteCode);
  if (!siteRow) {
    throw createAppError_('SITE_NOT_FOUND', '현장을 찾을 수 없습니다: ' + siteCode);
  }

  if (!isSiteSubmissionEnabled_(siteRow)) {
    throw createAppError_('SITE_INACTIVE', '관심고객 접수가 마감되었습니다');
  }

  var formType = getField_(siteRow, '폼타입') || 'simple';
  /** 생년월일은 항상 선택. 콘텐츠관리 시트는 접수에 쓰지 않는다. */
  var validated = validateSubmitParams_(params, formType, {
    requireBirthDate: false
  });

  return {
    siteCode: siteCode,
    siteRow: siteRow,
    validated: validated
  };
}

/**
 * simple / full 폼 필드 검증
 * options.requireBirthDate — 레거시 호환. 관심등록은 항상 선택(false).
 */
function validateSubmitParams_(params, formType, options) {
  var opts = options || {};
  var name = String(params.name || '').trim();
  var phone = normalizeMobilePhone_(params.phone);
  var privacyAgreed = (
    params.privacyAgreed === true ||
    params.privacyAgreed === 'true' ||
    params.privacyAgreed === 'Y'
  );

  if (!name) {
    throw createAppError_('VALIDATION_ERROR', '성함은 필수입니다');
  }
  if (!phone) {
    throw createAppError_('VALIDATION_ERROR', '올바른 연락처를 입력해주세요');
  }
  if (!privacyAgreed) {
    throw createAppError_('VALIDATION_ERROR', '개인정보 수집 및 이용에 동의해주세요');
  }

  var birthRaw = String(params.birthDate || params['생년월일'] || '').trim();
  if (opts.requireBirthDate === true && !birthRaw) {
    throw createAppError_('VALIDATION_ERROR', '생년월일을 입력해주세요');
  }
  var birthParsed = normalizeBirthDate_(birthRaw);
  if (!birthParsed.ok) {
    throw createAppError_('VALIDATION_ERROR', birthParsed.error);
  }

  var result = {
    name: name,
    phone: phone,
    ageRange: '',
    // 유형(consultType) 우선 — 없으면 관심평형(unitType) 폴백 (기존 현장 호환)
    consultType: String(params.consultType || params.unitType || '').trim(),
    reserveDate: String(params.visitDate || params.reserveDate || '').trim(),
    reserveTime: String(params.visitTime || params.reserveTime || '').trim(),
    birthDate: birthParsed.value,
    region: String(params.region || params['지역'] || '').trim(),
    inquiry: String(params.inquiry || params.source || '').trim(),
    utmSource: String(params.utmSource || params.utm_source || '').trim(),
    utmMedium: String(params.utmMedium || params.utm_medium || '').trim(),
    utmCampaign: String(params.utmCampaign || params.utm_campaign || '').trim()
  };

  if (formType === 'full') {
    result.ageRange = String(params.ageRange || '').trim();
    result.consultType = String(params.consultType || '').trim();
    result.reserveDate = String(params.reserveDate || '').trim();
    result.reserveTime = String(params.reserveTime || '').trim();

    if (!result.ageRange) {
      throw createAppError_('VALIDATION_ERROR', '연령대는 필수입니다');
    }
    if (!result.consultType) {
      throw createAppError_('VALIDATION_ERROR', '상담유형은 필수입니다');
    }
    if (!result.reserveDate) {
      throw createAppError_('VALIDATION_ERROR', '예약날짜는 필수입니다');
    }
    if (!result.reserveTime) {
      throw createAppError_('VALIDATION_ERROR', '예약시간은 필수입니다');
    }
  }

  return result;
}

/**
 * 접수관리 시트 저장 (헤더명 기준)
 * 1) VisitLanding_Master → 접수관리
 * 2) 현장관리.submissionSpreadsheetId → 현장별 독립 Spreadsheet
 */
function appendSubmissionRow_(siteRow, data, submissionId, submittedAt, rawParams, options) {
  var opts = options || {};
  var id = String(submissionId || '').trim();
  if (id && !opts.forceDuplicate && submissionIdExistsInSubmissions_(id)) {
    writeLog_(
      'SUBMISSION_APPEND_SKIP',
      getSiteCodeFromRow_(siteRow),
      '이미 접수관리에 있음 id=' + id
    );
    return null;
  }

  var rowData = buildSubmissionRowData_(
    siteRow,
    data,
    submissionId,
    submittedAt,
    rawParams,
    opts
  );

  appendRowByHeaders_(SHEET_NAMES.SUBMISSION, rowData);

  if (!opts.skipMirror) {
    mirrorSubmissionToSiteSpreadsheet_(siteRow, rowData, submissionId);
  }

  return rowData;
}

/**
 * 마스터·현장 시트 공통 행 데이터 (영문/한글 헤더 동시 키)
 */
function buildSubmissionRowData_(siteRow, data, submissionId, submittedAt, rawParams, options) {
  var params = rawParams || {};
  var opts = options || {};
  var siteCode = getSiteCodeFromRow_(siteRow);
  var siteName = getSiteNameFromRow_(siteRow);
  var managerName = getSiteField_(siteRow, ['managerName', '담당자명']);
  var managerPhone = getNotifyPhoneFromRow_(siteRow);
  var sourceUrl = String(params.sourceUrl || params.pageUrl || '').trim();
  var referer = String(params.referer || '').trim();
  var device = String(params.device || '').trim();
  var clientIp = String(params.clientIp || '').trim();
  var consultType = data.consultType || '방문예약';
  var validationStatus = String(opts.validationStatus || '정상접수').trim();
  var accepted = isAcceptedSubmissionStatus_(validationStatus);
  var suspicionReasons = String(opts.suspicionReasons || '').trim();
  /** 선택 마케팅 동의 — 컬럼 있을 때만 기록. 미표시/미체크= N (동의로 간주 금지) */
  var marketingAgreedRaw = params.marketingAgreed;
  var marketingAgreedYN = (
    marketingAgreedRaw === true ||
    marketingAgreedRaw === 'true' ||
    marketingAgreedRaw === 'Y' ||
    marketingAgreedRaw === 'y'
  ) ? 'Y' : 'N';

  return {
    // VisitLanding_Master (영문)
    'id': submissionId,
    'siteCode': siteCode,
    'createdAt': submittedAt,
    'name': data.name,
    'phone': data.phone,
    'marketingAgreed': marketingAgreedYN,
    '마케팅동의': marketingAgreedYN,
    'utmSource': data.utmSource,
    'utmMedium': data.utmMedium,
    'utmCampaign': data.utmCampaign,
    'referer': referer,
    'device': device,
    'ip': clientIp,
    'status': accepted ? '접수완료' : validationStatus,
    'memo': suspicionReasons,
    'validationStatus': validationStatus,
    // 레거시 (한글)
    '접수ID': submissionId,
    '접수일시': submittedAt,
    '현장코드': siteCode,
    '현장명': siteName,
    '성함': data.name,
    '연락처': data.phone,
    '연령대': data.ageRange,
    '상담유형': consultType,
    '예약날짜': data.reserveDate,
    '예약시간': data.reserveTime,
    'birthDate': data.birthDate || '',
    '생년월일': data.birthDate || '',
    'region': data.region || '',
    '지역': data.region || '',
    '기타문의': data.inquiry,
    'utm_source': data.utmSource,
    'utm_medium': data.utmMedium,
    'utm_campaign': data.utmCampaign,
    '유입URL': sourceUrl,
    'Referer': referer,
    '디바이스': device,
    'IP': clientIp,
    '담당자명': managerName,
    '담당자번호': managerPhone,
    '중복여부': validationStatus === '중복접수' ? 'Y' : 'N',
    '검증상태': validationStatus
  };
}

/**
 * 현장별 독립 Spreadsheet에 미러 저장
 * submissionSpreadsheetId 미설정 → 스킵 (마스터만 저장)
 * 저장 실패 → 시스템로그 기록, 접수 성공 유지
 */
function mirrorSubmissionToSiteSpreadsheet_(siteRow, rowData, submissionId) {
  var siteCode = getSiteCodeFromRow_(siteRow);
  var spreadsheetId = getSubmissionSpreadsheetId_(siteRow);

  if (!spreadsheetId) {
    return { mirrored: false, reason: 'NO_SPREADSHEET_ID' };
  }

  var tabName = getSubmissionSheetTabName_(siteRow);
  var ss = openSpreadsheetByIdOptional_(spreadsheetId);

  if (!ss) {
    writeLog_(
      'SUBMISSION_MIRROR_SKIP',
      siteCode,
      'Spreadsheet 열기 실패 id=' + spreadsheetId + ' submission=' + submissionId
    );
    return { mirrored: false, reason: 'SPREADSHEET_NOT_FOUND', spreadsheetId: spreadsheetId };
  }

  var sheet = getSheetInSpreadsheetOptional_(ss, tabName);
  if (!sheet) {
    writeLog_(
      'SUBMISSION_MIRROR_SKIP',
      siteCode,
      '탭 없음: ' + tabName + ' in ' + spreadsheetId
    );
    return { mirrored: false, reason: 'TAB_NOT_FOUND', spreadsheetId: spreadsheetId, sheetName: tabName };
  }

  try {
    appendRowToSheet_(sheet, rowData);
    writeLog_(
      'SUBMISSION_MIRROR_OK',
      siteCode,
      spreadsheetId + '/' + tabName + ' id=' + submissionId
    );
    return { mirrored: true, spreadsheetId: spreadsheetId, sheetName: tabName };
  } catch (err) {
    writeLog_(
      'SUBMISSION_MIRROR_FAIL',
      siteCode,
      spreadsheetId + ': ' + (err.message || String(err))
    );
    return { mirrored: false, reason: 'WRITE_ERROR', spreadsheetId: spreadsheetId };
  }
}

/**
 * complete.html 리다이렉트 URL (UTM 유지)
 */
function buildCompleteRedirectUrl_(siteCode, data) {
  var url = '/complete.html?site=' + encodeURIComponent(siteCode);
  if (data.utmSource) url += '&utm_source=' + encodeURIComponent(data.utmSource);
  if (data.utmMedium) url += '&utm_medium=' + encodeURIComponent(data.utmMedium);
  if (data.utmCampaign) url += '&utm_campaign=' + encodeURIComponent(data.utmCampaign);
  return url;
}

/**
 * 접수 성공 후 알림 발송 — 실패해도 예외 없음
 */
function notifyManagerOnSubmission_(siteRow, submission, rawParams) {
  var params = rawParams || {};
  var formType = getField_(siteRow, '폼타입') || 'simple';
  var reserveDisplay = buildReserveDisplay_(
    formType,
    submission.reserveDate,
    submission.reserveTime
  );

  var trafficSource = buildTrafficSourceLabel_(submission, params);

  return sendSubmissionNotification({
    siteRow: siteRow,
    submission: {
      name: submission.name,
      phone: submission.phone,
      inquiry: submission.inquiry || '',
      consultType: submission.consultType || '관심등록',
      reserveDisplay: reserveDisplay,
      birthDate: submission.birthDate || '',
      region: submission.region || '',
      trafficSource: trafficSource,
      submittedAt: new Date()
    }
  });
}

/**
 * 알림톡 #{경로}/예상경로 — utm_source 만.
 * 없거나 직접유입이면 공란 (랜딩URL·referer 넣지 않음)
 */
function buildTrafficSourceLabel_(submission, params) {
  var fromSub = String((submission && submission.utmSource) || '').trim();
  if (fromSub && fromSub !== '직접유입') return fromSub;
  var fromParams = String(
    (params && (params.utmSource || params.utm_source)) || ''
  ).trim();
  if (fromParams && fromParams !== '직접유입') return fromParams;
  return '';
}

function normalizeSubmissionField_(value) {
  return String(value || '').trim();
}

function normalizeConsultTypeForCompare_(value) {
  return normalizeSubmissionField_(value) || '방문예약';
}

function isSameSubmissionContent_(row, validated) {
  var rowName = getSiteField_(row, ['name', '성함']);
  var rowPhone = normalizePhone_(getSiteField_(row, ['phone', '연락처']));
  var rowConsult = getSiteField_(row, ['consultType', '상담유형']);
  var rowDate = getSiteField_(row, ['reserveDate', '예약날짜', 'visitDate']);
  var rowTime = getSiteField_(row, ['reserveTime', '예약시간', 'visitTime']);
  var rowBirth = getSiteField_(row, ['birthDate', '생년월일']);
  var rowRegion = getSiteField_(row, ['region', '지역']);
  var rowInquiry = getSiteField_(row, ['inquiry', '기타문의', 'source']);
  var rowAge = getSiteField_(row, ['ageRange', '연령대']);

  return (
    normalizeSubmissionField_(rowName) === normalizeSubmissionField_(validated.name) &&
    rowPhone === normalizePhone_(validated.phone) &&
    normalizeConsultTypeForCompare_(rowConsult) === normalizeConsultTypeForCompare_(validated.consultType) &&
    normalizeSubmissionField_(rowDate) === normalizeSubmissionField_(validated.reserveDate) &&
    normalizeSubmissionField_(rowTime) === normalizeSubmissionField_(validated.reserveTime) &&
    normalizeSubmissionField_(rowBirth) === normalizeSubmissionField_(validated.birthDate) &&
    normalizeSubmissionField_(rowRegion) === normalizeSubmissionField_(validated.region) &&
    normalizeSubmissionField_(rowInquiry) === normalizeSubmissionField_(validated.inquiry) &&
    normalizeSubmissionField_(rowAge) === normalizeSubmissionField_(validated.ageRange)
  );
}
