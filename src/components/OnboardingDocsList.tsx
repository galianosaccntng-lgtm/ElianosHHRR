import React, { useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  Clock,
  FileCheck2,
  Loader2,
  Mail,
  Phone,
  Send,
  ShieldCheck,
} from 'lucide-react';
import clsx from 'clsx';
import { InterviewSession, OnboardingState } from '../types';
import { adminI18n, AdminLang } from '../i18n-admin';

export const CURRENT_REQUIRED_ONBOARDING_DOCS = ['photo_id', 'i9_document_1', 'w4_form'];

export function getEffectiveOnboardingRequiredDocs(onboarding?: OnboardingState): string[] {
  if (!onboarding) return CURRENT_REQUIRED_ONBOARDING_DOCS;
  const req = Array.isArray(onboarding.requiredDocTypes) ? onboarding.requiredDocTypes : [];
  if (req.includes('i9_document_1') && onboarding.status !== 'completed') {
    return CURRENT_REQUIRED_ONBOARDING_DOCS;
  }
  return req.length > 0 ? req : CURRENT_REQUIRED_ONBOARDING_DOCS;
}

export function getOnboardingDocsProgress(onboarding?: OnboardingState) {
  const requiredDocTypes = getEffectiveOnboardingRequiredDocs(onboarding);
  const docs = Array.isArray(onboarding?.documents) ? onboarding.documents : [];
  const uploadedTypes = new Set(docs.map((d) => d.docType));
  const missingDocTypes = requiredDocTypes.filter((rt) => !uploadedTypes.has(rt));
  const uploadedRequiredCount = requiredDocTypes.length - missingDocTypes.length;

  return {
    requiredDocTypes,
    uploadedRequiredCount,
    totalRequiredCount: requiredDocTypes.length,
    missingDocTypes,
    hasAnyUploads: docs.length > 0,
    isComplete: missingDocTypes.length === 0,
  };
}

interface CardFeedback {
  tone: 'success' | 'warning' | 'error' | 'info';
  text: string;
}

interface OnboardingDocsListProps {
  sessions: InterviewSession[];
  adminToken: string | null;
  t: (typeof adminI18n)[AdminLang];
  onViewDocuments: (sessionId: string) => void;
  onOnboardingUpdated: (sessionId: string, onboarding: OnboardingState) => void;
}

export function OnboardingDocsList({
  sessions,
  adminToken,
  t,
  onViewDocuments,
  onOnboardingUpdated,
}: OnboardingDocsListProps) {
  const [sendingById, setSendingById] = useState<Record<string, boolean>>({});
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [feedbackById, setFeedbackById] = useState<Record<string, CardFeedback>>({});

  const docLabels = t.onboardingDocLabels as Record<string, string>;
  const getDocLabel = (docType: string) => docLabels[docType] || docType.replace(/_/g, ' ');

  const formatSkipReason = (reason: string | null | undefined, channel: 'email' | 'sms'): string => {
    if (reason === 'non_production') return t.onboardingDocsReasonNonProd;
    if (reason === 'no_email') return t.onboardingDocsReasonNoEmail;
    if (reason === 'no_phone') return t.onboardingDocsReasonNoPhone;
    if (reason === 'not_configured') return t.onboardingDocsReasonNotConfigured;
    if (channel === 'email' && reason === 'send_failed') return t.onboardingDocsReasonFailed;
    if (channel === 'sms' && reason === 'sms_failed') return t.onboardingDocsReasonFailed;
    return t.onboardingDocsReasonFailed;
  };

  const incompleteItems: Array<{ session: InterviewSession; progress: ReturnType<typeof getOnboardingDocsProgress> }> = [];
  const invitedItems: Array<{ session: InterviewSession; progress: ReturnType<typeof getOnboardingDocsProgress> }> = [];
  const completeItems: Array<{ session: InterviewSession; progress: ReturnType<typeof getOnboardingDocsProgress> }> = [];

  for (const session of sessions) {
    const onboarding = session.onboarding;
    if (!onboarding) continue;

    const progress = getOnboardingDocsProgress(onboarding);
    if (progress.hasAnyUploads) {
      if (progress.isComplete) {
        completeItems.push({ session, progress });
      } else {
        incompleteItems.push({ session, progress });
      }
    } else if (onboarding.token && onboarding.status !== 'completed') {
      invitedItems.push({ session, progress });
    }
  }

  const isRemindedWithin24Hours = (onboarding?: OnboardingState): boolean => {
    if (!onboarding?.reminderSentAt) return false;
    const sentTime = new Date(onboarding.reminderSentAt).getTime();
    if (Number.isNaN(sentTime)) return false;
    return Date.now() - sentTime < 24 * 60 * 60 * 1000;
  };

  const dispatchReminder = async (session: InterviewSession) => {
    if (!adminToken) return;
    const sessionId = session.id;
    setConfirmingId((prev) => (prev === sessionId ? null : prev));
    setSendingById((prev) => ({ ...prev, [sessionId]: true }));

    try {
      const res = await fetch(`/api/admin/sessions/${sessionId}/onboarding/remind`, {
        method: 'POST',
        headers: {
          'x-admin-passcode': adminToken,
        },
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok) {
        setFeedbackById((prev) => ({
          ...prev,
          [sessionId]: {
            tone: 'error',
            text: data?.error || t.onboardingDocsReminderError,
          },
        }));
        return;
      }

      if (data.onboarding) {
        onOnboardingUpdated(sessionId, data.onboarding);
      }

      if (data.nothingMissing) {
        setFeedbackById((prev) => ({
          ...prev,
          [sessionId]: {
            tone: 'info',
            text: t.onboardingDocsNothingMissing,
          },
        }));
        return;
      }

      const emailSent = Boolean(data.emailSent);
      const smsSent = Boolean(data.smsSent);
      const emailPart = emailSent
        ? t.onboardingDocsEmailSent
        : t.onboardingDocsEmailNotSent(formatSkipReason(data.emailSkippedReason, 'email'));
      const smsPart = smsSent
        ? t.onboardingDocsSmsSent
        : t.onboardingDocsSmsNotSent(formatSkipReason(data.smsSkippedReason, 'sms'));

      const anySent = emailSent || smsSent;
      setFeedbackById((prev) => ({
        ...prev,
        [sessionId]: {
          tone: anySent ? 'success' : 'warning',
          text: `${emailPart} · ${smsPart}`,
        },
      }));
    } catch {
      setFeedbackById((prev) => ({
        ...prev,
        [sessionId]: {
          tone: 'error',
          text: t.onboardingNetworkError,
        },
      }));
    } finally {
      setSendingById((prev) => ({ ...prev, [sessionId]: false }));
    }
  };

  const handleReminderClick = (session: InterviewSession) => {
    if (isRemindedWithin24Hours(session.onboarding)) {
      setConfirmingId(session.id);
      return;
    }
    dispatchReminder(session);
  };

  const renderCard = (
    session: InterviewSession,
    progress: ReturnType<typeof getOnboardingDocsProgress>,
    showReminderAction: boolean
  ) => {
    const onboarding = session.onboarding;
    const isClosedByHr = onboarding?.status === 'completed';
    const isSending = Boolean(sendingById[session.id]);
    const isConfirming = confirmingId === session.id;
    const feedback = feedbackById[session.id];
    const hasPriorReminder = Boolean(onboarding?.reminderSentAt || (onboarding?.reminderCount || 0) > 0);

    const formattedLastReminder = onboarding?.reminderSentAt
      ? new Date(onboarding.reminderSentAt).toLocaleString(t.localeCode, {
          dateStyle: 'medium',
          timeStyle: 'short',
        })
      : null;

    return (
      <div
        key={session.id}
        className="bg-white border border-[#E8DFD8] rounded-2xl p-5 shadow-xs hover:border-[#D4A373]/60 transition-all space-y-3"
      >
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div className="space-y-2 flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="font-serif font-bold text-base text-[#4B2C20]">
                {session.candidateInfo?.name || t.unnamedApplicant}
              </h4>
              <span className="text-[11px] font-medium px-2.5 py-0.5 rounded-full bg-[#FAF7F2] border border-[#E8DFD8] text-[#4B2C20]/80">
                {session.position || t.notSpecified}
              </span>
              <span
                className={clsx(
                  'text-[11px] font-bold px-2.5 py-0.5 rounded-full border',
                  progress.isComplete
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : progress.hasAnyUploads
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-neutral-100 border-neutral-200 text-neutral-700'
                )}
              >
                {t.onboardingDocsRequiredProgress(progress.uploadedRequiredCount, progress.totalRequiredCount)}
              </span>
              {isClosedByHr && (
                <span className="inline-flex items-center gap-1 text-[10px] uppercase tracking-wider font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
                  <ShieldCheck className="w-3 h-3" />
                  {t.onboardingDocsClosedByHr}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#4B2C20]/70">
              <span className="inline-flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-[#D4A373]" />
                {session.candidateInfo?.email || t.notRegistered}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Phone className="w-3.5 h-3.5 text-[#D4A373]" />
                {session.candidateInfo?.phone || t.notRegistered}
              </span>
            </div>

            {progress.missingDocTypes.length > 0 && (
              <div className="pt-1 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="font-bold text-amber-900">{t.onboardingDocsMissingLabel}</span>
                {progress.missingDocTypes.map((docType) => (
                  <span
                    key={docType}
                    className="px-2 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-950 font-medium"
                  >
                    {getDocLabel(docType)}
                  </span>
                ))}
              </div>
            )}

            {formattedLastReminder && (
              <p className="text-[11px] text-[#4B2C20]/60 inline-flex items-center gap-1">
                <Clock className="w-3 h-3 text-[#D4A373]" />
                {t.onboardingDocsLastReminder(formattedLastReminder)}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onViewDocuments(session.id)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-[#E8DFD8] bg-[#FAF7F2] hover:bg-[#F3EBE1] text-[#4B2C20] rounded-xl text-xs font-bold transition-colors"
            >
              <FileCheck2 className="w-3.5 h-3.5 text-[#D4A373]" />
              {t.onboardingDocsViewBtn}
            </button>

            {showReminderAction && !isClosedByHr && (
              <button
                type="button"
                onClick={() => handleReminderClick(session)}
                disabled={isSending}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#4B2C20] text-[#FAF7F2] hover:bg-[#3E2723] rounded-xl text-xs font-bold transition-colors shadow-xs disabled:opacity-50"
              >
                {isSending ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    {t.onboardingDocsSendingBtn}
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5 text-[#D4A373]" />
                    {hasPriorReminder ? t.onboardingDocsResendReminderBtn : t.onboardingDocsSendReminderBtn}
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {isConfirming && !isClosedByHr && (
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2 text-xs text-amber-950 font-medium">
              <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <span>{t.onboardingDocsRecentConfirmTitle}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmingId(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold text-[#4B2C20] bg-white border border-[#E8DFD8] hover:bg-[#FAF7F2] transition-colors"
              >
                {t.onboardingDocsCancelResendBtn}
              </button>
              <button
                type="button"
                onClick={() => dispatchReminder(session)}
                disabled={isSending}
                className="px-3 py-1.5 rounded-lg text-xs font-bold text-white bg-amber-700 hover:bg-amber-800 transition-colors disabled:opacity-50"
              >
                {t.onboardingDocsConfirmResendBtn}
              </button>
            </div>
          </div>
        )}

        {feedback && (
          <div
            className={clsx(
              'p-3 rounded-xl flex items-start gap-2 text-xs font-medium border',
              feedback.tone === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : feedback.tone === 'info'
                  ? 'bg-blue-50 border-blue-200 text-blue-900'
                  : feedback.tone === 'error'
                    ? 'bg-red-50 border-red-200 text-red-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
            )}
          >
            {feedback.tone === 'success' || feedback.tone === 'info' ? (
              <CheckCircle2
                className={clsx(
                  'w-4 h-4 shrink-0 mt-0.5',
                  feedback.tone === 'success' ? 'text-emerald-600' : 'text-blue-600'
                )}
              />
            ) : (
              <AlertCircle
                className={clsx(
                  'w-4 h-4 shrink-0 mt-0.5',
                  feedback.tone === 'error' ? 'text-red-600' : 'text-amber-600'
                )}
              />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-8">
      {/* Section 1: Incomplete — missing required documents */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E8DFD8]">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-amber-700" />
            <h3 className="font-serif font-bold text-base text-[#4B2C20]">
              {t.onboardingDocsSectionIncomplete}
            </h3>
          </div>
          <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900">
            {incompleteItems.length}
          </span>
        </div>

        {incompleteItems.length === 0 ? (
          <div className="bg-white/70 border border-[#E8DFD8] rounded-2xl p-6 text-center text-sm text-[#4B2C20]/60">
            {t.onboardingDocsEmptyIncomplete}
          </div>
        ) : (
          <div className="space-y-3">
            {incompleteItems.map(({ session, progress }) => renderCard(session, progress, true))}
          </div>
        )}
      </section>

      {/* Section 2: Invited — nothing uploaded yet */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E8DFD8]">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-[#4B2C20]/70" />
            <h3 className="font-serif font-bold text-base text-[#4B2C20]">
              {t.onboardingDocsSectionInvited}
            </h3>
          </div>
          <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-neutral-200 text-neutral-800">
            {invitedItems.length}
          </span>
        </div>

        {invitedItems.length === 0 ? (
          <div className="bg-white/70 border border-[#E8DFD8] rounded-2xl p-6 text-center text-sm text-[#4B2C20]/60">
            {t.onboardingDocsEmptyInvited}
          </div>
        ) : (
          <div className="space-y-3">
            {invitedItems.map(({ session, progress }) => renderCard(session, progress, true))}
          </div>
        )}
      </section>

      {/* Section 3: Complete — all required documents uploaded */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E8DFD8]">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            <h3 className="font-serif font-bold text-base text-[#4B2C20]">
              {t.onboardingDocsSectionComplete}
            </h3>
          </div>
          <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
            {completeItems.length}
          </span>
        </div>

        {completeItems.length === 0 ? (
          <div className="bg-white/70 border border-[#E8DFD8] rounded-2xl p-6 text-center text-sm text-[#4B2C20]/60">
            {t.onboardingDocsEmptyComplete}
          </div>
        ) : (
          <div className="space-y-3">
            {completeItems.map(({ session, progress }) => renderCard(session, progress, false))}
          </div>
        )}
      </section>
    </div>
  );
}
