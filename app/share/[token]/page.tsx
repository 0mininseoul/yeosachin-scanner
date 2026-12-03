import { redirect } from 'next/navigation';
import { resultLandingShareUrl } from '@/lib/services/result-share';

export default function RetiredResultSharePage() {
    redirect(resultLandingShareUrl('legacy_link'));
}
