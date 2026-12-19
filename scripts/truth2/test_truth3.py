"""Synthetic policy tests, not evidence of live model or country performance."""
import json, tempfile, unittest
from pathlib import Path
from collect import boards
from engine import make
from truth3 import check_claims, dossier, geography, leads, resolve

ROLE = ' '.join('word'+str(i) for i in range(70))
JOB = dict(company='Sample',title='Engineer',source='remoteok',source_id='test',
           apply_url='https://remoteok.com/jobs/1',location='Worldwide',description_md=ROLE,
           first_seen_at=None,posted_at=None)


def page(seq, u, text, kind='application'):
    return dict(seq=seq,url=u,requested=u,owner='Sample',text=text,status='read',kind=kind,
                at='2026-01-01T00:00:00+00:00',published=None,sha256=str(seq))


class Policy(unittest.TestCase):
    def setUp(self):
        self.listing = page(1, JOB['apply_url'],'Sample Engineer','listing')
        self.site = page(2,'https://sample.test/careers','Sample careers','employer')
        self.role = page(3,'https://sample.test/jobs/1','Sample Engineer '+ROLE)
        self.raw = ['','<a href="https://sample.test/jobs/1">Apply now</a>',
                    '<a href="/jobs/1">Engineer</a>', '<h1>Engineer</h1>Sample '+ROLE]

    def raw_for(self,p):
        return self.raw[p['seq']]

    def match(self):
        return resolve(JOB,self.listing,self.site,self.raw_for,[self.role],'sample.test')

    def test_providers(self):
        for source,h in boards.items():
            if source == 'greenhouse':
                continue
            j = dict(JOB,source=source,apply_url='https://'+h+'/jobs/1')
            r = resolve(j,dict(self.listing,url=j['apply_url'],requested=j['apply_url']),self.site,self.raw_for,[self.role],'sample.test')
            self.assertEqual(r['requisition'],self.role['url'])
            self.assertIsNone(r['originalPublisher'])

    def test_greenhouse(self):
        u='https://boards.greenhouse.io/tenant/jobs/42'
        j=dict(JOB,apply_url=u,source='greenhouse',source_id='greenhouse:tenant:42')
        api=leads(j,u,'')[0]
        self.role.update(url=api,requested=api)
        self.listing.update(url=u,requested=u)
        self.raw[2]='<a href="https://boards.greenhouse.io/tenant">Careers</a>'
        self.raw[3]=json.dumps(dict(id=42,title='Engineer',company_name='Sample',absolute_url=u,content=ROLE))
        def match():
            return resolve(j,self.listing,self.site,self.raw_for,[self.role],'sample.test')['requisition']
        self.assertEqual(match(),u)
        self.raw[3]=self.raw[3].replace('Sample','Unrelated')
        self.assertIsNone(match())
        self.assertFalse(leads(dict(j,source_id='greenhouse:other:42'),u,''))

    def test_not_a_shift_requirement(self):
        self.assertFalse(geography(dict(JOB,description_md='Support partners or teams across time zones.'))[1])

    def test_mismatched_listing(self):
        self.listing['text']='Another Co - Finance'
        self.assertIsNone(self.match()['requisition'])

    def test_no_link_no_proof(self):
        self.raw[2]='Sample'
        self.assertFalse(self.match()['requisition'])

    def test_no_recycled_description(self):
        self.role['text']='Sample Engineer new role'
        self.assertFalse(self.match()['requisition'])

    def test_no_wrong_title(self):
        self.raw[3]='<h1>Senior Engineer</h1>'
        self.assertFalse(self.match()['requisition'])

    def test_closed(self):
        self.role['text']+=' Position closed'
        self.assertFalse(self.match()['requisition'])

    def test_blocked(self):
        self.listing['status']='blocked'
        self.assertFalse(self.match()['requisition'])

    def test_restrictions(self):
        for loc in ('Worldwide','EMEA','Remote','Kenya'):
            self.assertEqual(geography(dict(JOB,location=loc))[0],'unknown')
        for clause in ('Must live in Canada.', 'Work authorization required.', 'Not hiring in Kenya.', 'UTC+2.', 'Only until 2022.'):
            self.assertIn('conflict',geography(dict(JOB,location='Kenya'),'We are hiring in Kenya. '+clause)[0])
        self.assertNotIn('hours',geography(dict(JOB,description_md='Working across time zones.'))[1])

    def test_dossier(self):
        a=page(1,'https://www.reuters.com/article','Sample founded in 1980.'); b=page(2,'https://www.bbc.com/news','Sample founded in 2003.')
        entries=dossier('Sample',[a,b,dict(a,seq=3),dict(b,status='blocked',seq=4),dict(b,kind='search:v3',seq=5)])
        self.assertEqual(len(entries),2)
        self.assertTrue(all(x['possibleConflict'] and x['status']=='lead only' for x in entries))

    def test_packet_and_claims(self):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp)
            for k,v in {'jobs':[JOB],'log':[self.listing,self.site,self.role],'v3-anchors':{'Sample':'sample.test/careers'},'run':'test'}.items():
                (d/k).write_text(json.dumps(v))
            for i,r in enumerate(self.raw):
                (d/str(i)).write_text(r)
            _,_,packets=make(d)
        p=packets[0]
        self.assertEqual(p['channel'],self.role['url'])
        good=[('Listing title: Engineer.',[1]),('Listed company: Sample.',[1]),('Employer-linked requisition matched.',[4])]
        bad=[('Listing title: Engineer.',[2]),('Listed company: Sample.',[True]),('Listed company: Sample.',[999]),('They are hiring in Nigeria.',[1]),('No visa needed.',[4]),('Worldwide means eligible.',[1]),('The firm was founded in 1999.',[1]),('They committed fraud.',[4]),('They were sued.',[1]),('Safe because verified.',[4]),('Listing title: Engineer. Therefore apply.',[1]),('Listed company: Sample.',[1,4])]
        decisions=check_claims(p,dict(claims=[dict(text=t,refs=r) for t,r in good+bad]))
        self.assertEqual([x['decision'] for x in decisions],['supported']*3+['withhold']*12)
        self.assertFalse(any('text' in x for x in decisions[3:]))
