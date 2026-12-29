import React, { useState, useEffect } from 'react';
import { Upload, CheckCircle2, AlertCircle, ExternalLink, X } from 'lucide-react';

interface UploadedDoc {
  docType: string;
  fileName: string;
  uploadedAt: string;
}

interface OnboardingSessionData {
  candidateName: string;
  language: 'en' | 'es';
  requiredDocTypes: string[];
  optionalDocTypes?: string[];
  uploaded: UploadedDoc[];
  status: 'not_started' | 'invited' | 'in_progress' | 'submitted' | 'completed';
}

interface DocMetadata {
  label: { en: string; es: string };
  help?: { en: string; es: string };
  linkUrl?: string;
  linkText?: { en: string; es: string };
}

const DOC_METADATA: Record<string, DocMetadata> = {
  photo_id: {
    label: {
      en: 'Government-issued photo ID',
      es: 'Identificación oficial con foto',
    },
    help: {
      en: "Driver's license, state ID, passport, or another government-issued photo ID. If you are under 18 and don't have one, a school ID with photo is accepted. This is for your employee file and is separate from Form I-9.",
      es: 'Licencia de conducir, ID estatal, pasaporte u otra identificación oficial con foto. Si eres menor de 18 y no tienes una, se acepta una identificación escolar con foto. Es para tu expediente de empleado y es independiente del Formulario I-9.',
    },
  },
  i9_document_1: {
    label: {
      en: 'Proof of identity and work authorization (Form I-9)',
      es: 'Prueba de identidad y autorización de trabajo (Formulario I-9)',
    },
    help: {
      en: "You choose which documents to present. Option 1: ONE document from List A (for example, U.S. passport or Permanent Resident Card). Option 2: ONE from List B (for example, driver's license or state ID) plus ONE from List C (for example, birth certificate or unrestricted Social Security card). These are only examples; see the full list. Bring the originals on your first day. You may use the same photo ID you uploaded above if you choose; in that case, upload it here too.",
      es: 'Tú eliges qué documentos presentar. Opción 1: UN documento de la Lista A (por ejemplo, pasaporte de EE. UU. o tarjeta de residente permanente). Opción 2: UNO de la Lista B (por ejemplo, licencia de conducir o identificación estatal) más UNO de la Lista C (por ejemplo, acta de nacimiento o tarjeta de Seguro Social sin restricciones). Son solo ejemplos; consulta la lista completa. Trae los originales tu primer día. Si lo prefieres, puedes usar la misma identificación con foto que subiste arriba; en ese caso, súbela también aquí.',
    },
    linkUrl: 'https://www.uscis.gov/i-9-central/form-i-9-acceptable-documents',
    linkText: {
      en: 'View USCIS Acceptable Documents',
      es: 'Ver lista de documentos aceptables (USCIS)',
    },
  },
  i9_document_2: {
    label: {
      en: 'Second I-9 document (needed if your first one is from List B or List C)',
      es: 'Segundo documento I-9 (necesario si el primero es de la Lista B o C)',
    },
  },
  ssn_card: {
    label: {
      en: 'Social Security card (optional, for payroll only)',
      es: 'Tarjeta de Seguro Social (opcional, solo para nómina)',
    },
    help: {
      en: 'Used only to confirm your name and number for payroll and tax forms. It is not required for Form I-9. Skip it if you already uploaded it.',
      es: 'Se usa solo para confirmar tu nombre y número para nómina e impuestos. No es obligatoria para el Formulario I-9. Omítela si ya la subiste.',
    },
  },
  w4_form: {
    label: {
      en: 'Signed Form W-4',
      es: 'Formulario W-4 firmado',
    },
    linkUrl: 'https://www.irs.gov/pub/irs-pdf/fw4.pdf',
    linkText: {
      en: 'Download Form W-4 (IRS PDF)',
      es: 'Descargar Formulario W-4 (PDF del IRS)',
    },
  },
  age_proof: {
    label: {
      en: 'Proof of age (only if under 18)',
      es: 'Prueba de edad (solo menores de 18)',
    },
  },
  direct_deposit: {
    label: {
      en: 'Direct deposit form (optional)',
      es: 'Depósito directo (opcional)',
    },
  },
  emergency_contact: {
    label: {
      en: 'Emergency contact (optional)',
      es: 'Contacto de emergencia (opcional)',
    },
  },
  // Legacy document type preserved for existing sessions
  work_authorization: {
    label: {
      en: 'Work Authorization (I-9)',
      es: 'Autorización de Empleo (I-9)',
    },
  },
};

const translations = {
  es: {
    invalidLink: 'Enlace Inválido',
    invalidLinkDesc: 'Este enlace ya no es válido. Contacta a RRHH para solicitar uno nuevo.',
    missingTokenDesc: 'Falta el código de acceso en el enlace. Por favor usa el enlace completo que te envió RRHH.',
    expiredLinkDesc: 'Este enlace ha vencido. Por favor contacta a RRHH para recibir un nuevo enlace.',
    completedLinkTitle: 'Contratación Completada',
    completedLinkDesc: 'Tu proceso de contratación ya fue marcado como completado por RRHH. Si necesitas enviar algo adicional, contacta a RRHH.',
    networkError: 'Error de conexión. Verifica tu internet e intenta nuevamente.',
    fileTooLarge: 'El archivo es demasiado grande (máximo 10 MB).',
    invalidFormat: 'Formato de archivo no permitido. Usa JPG, PNG, HEIC/HEIF o PDF.',
    storageUnavailable: 'El servicio de almacenamiento no está disponible en este momento. Intenta de nuevo en unos minutos.',
    uploadError: 'No se pudo subir el documento. Intenta nuevamente.',
    thankYou: '¡Gracias!',
    completedDesc: 'Todos tus documentos han sido revisados y tu proceso de contratación está completo.',
    submittedBannerTitle: '¡Gracias! Ya recibimos tus documentos requeridos.',
    submittedBannerDesc: 'Nuestro equipo de RRHH los revisará pronto. Si lo necesitas, todavía puedes subir documentos opcionales o reemplazar archivos hasta que RRHH marque el proceso como completado.',
    welcomeTeam: (name: string) => (name ? `¡Bienvenido/a al equipo, ${name}!` : '¡Bienvenido/a al equipo!'),
    pleaseUpload: 'Por favor, sube tus documentos de contratación de manera segura para completar tu incorporación.',
    progress: 'Progreso de documentos requeridos',
    requiredHeading: 'Requeridos',
    optionalHeading: 'Opcionales / si aplica',
    optionalSubtitle: 'Sube estos documentos únicamente si aplican a tu caso o si deseas enviarlos ahora.',
    pending: 'Subida pendiente',
    optionalPending: 'Opcional — aún no subido',
    replace: 'Reemplazar',
    upload: 'Subir',
    dismiss: 'Cerrar',
  },
  en: {
    invalidLink: 'Invalid Link',
    invalidLinkDesc: 'This link is no longer valid. Please contact HR to request a new one.',
    missingTokenDesc: 'No access token was found in this link. Please open the full link sent by HR.',
    expiredLinkDesc: 'This link has expired. Please contact HR to request a new link.',
    completedLinkTitle: 'Onboarding Completed',
    completedLinkDesc: 'Your onboarding has already been marked complete by HR. If you need to submit anything else, please contact HR.',
    networkError: 'Connection error. Please check your internet and try again.',
    fileTooLarge: 'File is too large (max 10 MB).',
    invalidFormat: 'Unsupported file format. Please upload JPG, PNG, HEIC/HEIF, or PDF.',
    storageUnavailable: 'Document storage is temporarily unavailable. Please try again in a few minutes.',
    uploadError: 'Could not upload document. Please try again.',
    thankYou: 'Thank you!',
    completedDesc: 'All your documents have been reviewed and your onboarding is complete.',
    submittedBannerTitle: 'Thank you! We received your required documents.',
    submittedBannerDesc: 'Our HR team will review them shortly. You can still upload optional documents or replace files until HR marks your onboarding as completed.',
    welcomeTeam: (name: string) => (name ? `Welcome to the team, ${name}!` : 'Welcome to the team!'),
    pleaseUpload: 'Please securely upload your hiring documents to complete your onboarding.',
    progress: 'Required Documents Progress',
    requiredHeading: 'Required',
    optionalHeading: 'Optional / if applicable',
    optionalSubtitle: 'Upload these only if they apply to you or if you want to share them now.',
    pending: 'Pending upload',
    optionalPending: 'Optional — not uploaded yet',
    replace: 'Replace',
    upload: 'Upload',
    dismiss: 'Dismiss',
  },
};

function getBrowserFallbackLang(): 'en' | 'es' {
  if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('es')) {
    return 'es';
  }
  return 'en';
}

function getLocalizedErrorFromResponse(
  status: number,
  code: string | undefined,
  t: (typeof translations)['en'] | (typeof translations)['es']
): string {
  if (status === 413 || code === 'FILE_TOO_LARGE') return t.fileTooLarge;
  if (status === 503 || code === 'STORAGE_UNAVAILABLE') return t.storageUnavailable;
  if (code === 'INVALID_FORMAT') return t.invalidFormat;
  if (code === 'TOKEN_EXPIRED') return t.expiredLinkDesc;
  if (code === 'ONBOARDING_COMPLETED') return t.completedLinkDesc;
  if (code === 'INVALID_TOKEN') return t.invalidLinkDesc;
  if (code === 'MISSING_TOKEN') return t.missingTokenDesc;
  return t.uploadError;
}

export function Onboarding() {
  const [token, setToken] = useState<string | null>(null);
  const [session, setSession] = useState<OnboardingSessionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErrorCode, setLoadErrorCode] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState<Record<string, boolean>>({});

  const fallbackLang = getBrowserFallbackLang();

  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const tokenParam = urlParams.get('token');

    if (!tokenParam) {
      setLoadErrorCode('MISSING_TOKEN');
      setLoading(false);
      return;
    }

    setToken(tokenParam);

    fetch(`/api/onboarding/session?token=${encodeURIComponent(tokenParam)}`)
      .then(async (res) => {
        let data: any = {};
        try {
          data = await res.json();
        } catch {
          data = {};
        }
        return { status: res.status, data };
      })
      .then(({ status, data }) => {
        if (status !== 200) {
          setLoadErrorCode(data.code || (status === 403 ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN'));
        } else {
          setSession(data);
        }
      })
      .catch(() => {
        setLoadErrorCode('NETWORK_ERROR');
      })
      .finally(() => setLoading(false));
  }, []);

  const activeLang: 'en' | 'es' = session?.language === 'es' || session?.language === 'en'
    ? session.language
    : fallbackLang;
  const t = translations[activeLang];

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>, docType: string) => {
    const file = e.target.files?.[0];
    if (!file || !token) return;

    setUploadError(null);

    if (file.size > 10 * 1024 * 1024) {
      setUploadError(t.fileTooLarge);
      if (e.target) e.target.value = '';
      return;
    }

    setUploading((prev) => ({ ...prev, [docType]: true }));

    const formData = new FormData();
    formData.append('token', token);
    formData.append('docType', docType);
    formData.append('file', file);

    try {
      const res = await fetch('/api/onboarding/upload', {
        method: 'POST',
        body: formData,
      });
      let data: any = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }

      if (!res.ok) {
        setUploadError(getLocalizedErrorFromResponse(res.status, data.code, t));
      } else {
        setSession((prev) =>
          prev
            ? {
                ...prev,
                status: data.status,
                uploaded: data.uploaded,
              }
            : prev
        );
      }
    } catch {
      setUploadError(t.networkError);
    } finally {
      setUploading((prev) => ({ ...prev, [docType]: false }));
      if (e.target) e.target.value = '';
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-red-900"></div>
      </div>
    );
  }

  if (loadErrorCode || !session) {
    const isCompletedErr = loadErrorCode === 'ONBOARDING_COMPLETED';
    const errorTitle = isCompletedErr ? t.completedLinkTitle : t.invalidLink;
    const errorMessage =
      loadErrorCode === 'MISSING_TOKEN'
        ? t.missingTokenDesc
        : loadErrorCode === 'TOKEN_EXPIRED'
          ? t.expiredLinkDesc
          : loadErrorCode === 'ONBOARDING_COMPLETED'
            ? t.completedLinkDesc
            : loadErrorCode === 'NETWORK_ERROR'
              ? t.networkError
              : t.invalidLinkDesc;

    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <div className="max-w-md w-full bg-white p-8 rounded-2xl shadow-sm text-center border border-gray-100">
          {isCompletedErr ? (
            <div className="w-16 h-16 bg-green-50 rounded-full flex items-center justify-center mx-auto mb-4">
              <CheckCircle2 className="w-8 h-8 text-green-600" />
            </div>
          ) : (
            <AlertCircle className="w-12 h-12 text-gray-400 mx-auto mb-4" />
          )}
          <h2 className="text-xl font-serif font-bold text-gray-900 mb-2">{errorTitle}</h2>
          <p className="text-gray-600">{errorMessage}</p>
        </div>
      </div>
    );
  }

  const { candidateName, requiredDocTypes = [], optionalDocTypes = [], uploaded = [], status } = session;

  const totalRequired = requiredDocTypes.length;
  const uploadedRequiredCount = requiredDocTypes.filter((rt) =>
    uploaded.some((u: UploadedDoc) => u.docType === rt)
  ).length;
  const progressPercent = totalRequired > 0 ? Math.round((uploadedRequiredCount / totalRequired) * 100) : 100;

  const getDocMeta = (type: string): DocMetadata => {
    return (
      DOC_METADATA[type] || {
        label: { en: type.replace(/_/g, ' '), es: type.replace(/_/g, ' ') },
      }
    );
  };

  if (status === 'completed') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <div className="max-w-md w-full bg-white p-8 rounded-2xl shadow-sm text-center border border-gray-100">
          <div className="w-16 h-16 bg-green-50 rounded-full flex items-center justify-center mx-auto mb-4">
            <CheckCircle2 className="w-8 h-8 text-green-600" />
          </div>
          <h2 className="text-2xl font-serif font-bold text-gray-900 mb-2">{t.thankYou}</h2>
          <p className="text-gray-600">{t.completedDesc}</p>
        </div>
      </div>
    );
  }

  const renderDocRow = (docType: string, isOptional: boolean) => {
    const uploadedDoc = uploaded.find((u: UploadedDoc) => u.docType === docType);
    const isUploading = Boolean(uploading[docType]);
    const meta = getDocMeta(docType);

    return (
      <div key={docType} className="p-6 flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <h3 className="font-medium text-gray-900 flex items-center gap-2">
            <span>{meta.label[activeLang]}</span>
            {uploadedDoc && <CheckCircle2 className="w-4 h-4 text-green-600 shrink-0" />}
          </h3>

          {meta.help && (
            <p className="text-sm text-gray-600 leading-relaxed">{meta.help[activeLang]}</p>
          )}

          {meta.linkUrl && meta.linkText && (
            <div>
              <a
                href={meta.linkUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-red-900 hover:text-red-700 underline underline-offset-2"
              >
                <span>{meta.linkText[activeLang]}</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </a>
            </div>
          )}

          {uploadedDoc ? (
            <p className="text-sm text-emerald-700 font-medium truncate max-w-md">
              {uploadedDoc.fileName}
            </p>
          ) : (
            <p className="text-sm text-gray-500">
              {isOptional ? t.optionalPending : t.pending}
            </p>
          )}
        </div>

        <div className="flex shrink-0 sm:pt-0.5">
          <label
            className={`relative flex items-center justify-center gap-2 px-4 py-2 rounded-lg font-medium transition-colors cursor-pointer border ${
              uploadedDoc || isOptional
                ? 'border-gray-200 text-gray-700 hover:bg-gray-50 bg-white'
                : 'bg-red-900 text-white hover:bg-red-800 border-red-900'
            }`}
          >
            {isUploading ? (
              <div className="animate-spin rounded-full h-4 w-4 border-2 border-current border-t-transparent" />
            ) : (
              <>
                <Upload className="w-4 h-4" />
                <span>{uploadedDoc ? t.replace : t.upload}</span>
              </>
            )}
            <input
              type="file"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif,application/pdf"
              onChange={(e) => handleFileUpload(e, docType)}
              disabled={isUploading}
            />
          </label>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 pb-12">
      <div className="bg-red-900 text-white pt-12 pb-24 px-4 relative">
        <div className="max-w-3xl mx-auto">
          <h1 className="text-3xl font-serif font-bold mb-2">{t.welcomeTeam(candidateName)}</h1>
          <p className="text-red-100 opacity-90 max-w-xl">{t.pleaseUpload}</p>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 -mt-12 relative z-10 space-y-6">
        {status === 'submitted' && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 flex items-start gap-3.5 shadow-sm">
            <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <h2 className="font-semibold text-emerald-950">{t.submittedBannerTitle}</h2>
              <p className="text-sm text-emerald-800 mt-1">{t.submittedBannerDesc}</p>
            </div>
          </div>
        )}

        {uploadError && (
          <div
            role="alert"
            className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-start justify-between gap-3 text-red-900 shadow-sm"
          >
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <p className="text-sm font-medium">{uploadError}</p>
            </div>
            <button
              type="button"
              onClick={() => setUploadError(null)}
              aria-label={t.dismiss}
              className="p-1 text-red-700 hover:bg-red-100 rounded-lg transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Required Documents Section */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
          <div className="p-6 border-b border-gray-100">
            <div className="flex justify-between items-center mb-2">
              <span className="text-sm font-semibold text-gray-800 uppercase tracking-wider">
                {t.requiredHeading} — {t.progress}
              </span>
              <span className="text-sm font-bold text-gray-900">
                {uploadedRequiredCount} / {totalRequired}
              </span>
            </div>
            <div className="w-full bg-gray-100 h-2 rounded-full overflow-hidden">
              <div
                className="bg-red-900 h-full transition-all duration-500 ease-in-out"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>

          <div className="divide-y divide-gray-100">
            {requiredDocTypes.map((docType) => renderDocRow(docType, false))}
          </div>
        </div>

        {/* Optional Documents Section */}
        {optionalDocTypes.length > 0 && (
          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
            <div className="p-6 border-b border-gray-100">
              <h2 className="text-sm font-semibold text-gray-800 uppercase tracking-wider">
                {t.optionalHeading}
              </h2>
              <p className="text-sm text-gray-500 mt-1">{t.optionalSubtitle}</p>
            </div>

            <div className="divide-y divide-gray-100">
              {optionalDocTypes.map((docType) => renderDocRow(docType, true))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
