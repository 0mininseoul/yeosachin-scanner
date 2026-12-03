import type { Metadata } from 'next';
import { CherryReportForm } from '@/components/cherry/report-form';
import { CherryBar } from '@/components/cherry/shell';

export const metadata: Metadata = { title: '체리 이용 신고' };

export default function CherryTargetReportPage() {
    return <main className="ch-column">
        <CherryBar />
        <CherryReportForm />
    </main>;
}
