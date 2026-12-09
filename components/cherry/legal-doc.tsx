import type { ReactNode } from 'react';
import { CherryBar } from './shell';
import styles from './legal-doc.module.css';

/** Cherry's own terms and privacy policy: one reading column under the Cherry bar. */
export function CherryLegalDoc({ title, effective, lead, closing, children }: {
    title: string;
    effective: string;
    lead: ReactNode;
    closing: ReactNode;
    children: ReactNode;
}) {
    return <main className={`ch-column ${styles.doc}`}>
        <CherryBar />
        <p className={styles.eyebrow}>체리 · 남친 맞팔 알리미</p>
        <h1 className="ch-title">{title}</h1>
        <div className={styles.lead}>{lead}</div>
        <p className={styles.effective}>시행일 {effective}</p>
        <div className={styles.body}>{children}</div>
        <div className={styles.closing}>{closing}</div>
    </main>;
}

export function Article({ id, title, children }: { id?: string; title: string; children: ReactNode }) {
    return <section id={id} className={styles.article}>
        <h2>{title}</h2>
        {children}
    </section>;
}

export function Note({ children }: { children: ReactNode }) {
    return <p className={styles.note}>{children}</p>;
}

/** A two-column table as a list: the name on one line, what it is for below it. */
export function Pairs({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
    return <dl className={styles.pairs}>
        {rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
    </dl>;
}

/** One card per row of what would be a table: the title is the row's first cell. */
export function Cards({ rows }: { rows: readonly { title: ReactNode; fields: readonly (readonly [string, ReactNode])[] }[] }) {
    return <ul className={styles.cards}>
        {rows.map((row, index) => <li key={index} className={styles.card}>
            <h3>{row.title}</h3>
            <dl>
                {row.fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
            </dl>
        </li>)}
    </ul>;
}
