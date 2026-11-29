@IsTest
private class HFC_DocAgentTest {

    private static final String PAN = 'ABCDE1234F';

    @TestSetup
    static void setup() {
        Account a = new Account(Name = 'Test Applicant');
        insert a;
        insert new Opportunity(Name = 'Test Two-Wheeler Loan', AccountId = a.Id, StageName = 'Prospecting',
            CloseDate = Date.today().addDays(30), PAN_Number__c = PAN);
    }

    private static Id addFile(Id oppId, String title) {
        ContentVersion v = new ContentVersion(Title = title, PathOnClient = title + '.png',
            VersionData = Blob.valueOf('image'), FirstPublishLocationId = oppId);
        insert v;
        return [SELECT ContentDocumentId FROM ContentVersion WHERE Id = :v.Id].ContentDocumentId;
    }

    private static Opportunity opp() {
        return [SELECT Id, Aadhaar_Status__c, RC_Status__c, Document_Checklist_Status__c, RC_Owner_Name__c,
                RC_Registration_Number__c, RC_Manufacture_Month__c, RC_Extraction_Notes__c FROM Opportunity LIMIT 1];
    }

    @IsTest
    static void verifyPan_findsApplication() {
        HFC_VerifyPanAction.Request req = new HFC_VerifyPanAction.Request();
        req.panNumber = ' abcde1234f ';
        HFC_VerifyPanAction.Response r = HFC_VerifyPanAction.verify(new List<HFC_VerifyPanAction.Request>{ req })[0];
        System.assert(r.panValid);
        System.assert(r.applicationFound);
        System.assertEquals(opp().Id, r.opportunityId);
        System.assertEquals('Aadhaar', r.nextDocument);
        System.assertEquals('Pending', r.checklistStatus);
    }

    @IsTest
    static void verifyPan_rejectsBadFormatAndUnknownPan() {
        HFC_VerifyPanAction.Request bad = new HFC_VerifyPanAction.Request();
        bad.panNumber = '12345';
        HFC_VerifyPanAction.Request unknown = new HFC_VerifyPanAction.Request();
        unknown.panNumber = 'ZZZZZ9999Z';
        List<HFC_VerifyPanAction.Response> rs = HFC_VerifyPanAction.verify(new List<HFC_VerifyPanAction.Request>{ bad, unknown });
        System.assert(!rs[0].panValid);
        System.assert(rs[1].panValid);
        System.assert(!rs[1].applicationFound);
    }

    @IsTest
    static void fullFlow_aadhaarThenRc_completesChecklist() {
        Id oppId = opp().Id;
        Id aadhaarDoc = addFile(oppId, 'IMG_0001');

        HFC_RecordAadhaarAction.Request a = new HFC_RecordAadhaarAction.Request();
        a.opportunityId = oppId;
        HFC_RecordAadhaarAction.Response ar = HFC_RecordAadhaarAction.record(new List<HFC_RecordAadhaarAction.Request>{ a })[0];
        System.assert(ar.success, ar.message);
        System.assertEquals('Aadhaar - ' + PAN, ar.documentTitle);
        System.assertEquals('RC', ar.nextDocument);
        System.assertEquals('In Progress', ar.checklistStatus);

        addFile(oppId, 'IMG_0002');
        HFC_DocAgentService.mockPromptResponse = '```json\n{"is_eligible": true, "eligibility_reason": "Indian RC", '
            + '"owner_name": "RAHUL VERMA", "registration_number": "MH12AB1234", "vehicle_make": "HERO MOTOCORP LTD", '
            + '"vehicle_model": "SPLENDOR PLUS", "chassis_number": "MBLHA10ABCD123456", "engine_number": "HA10AB12345", '
            + '"manufacture_year": "2021", "manufacture_month": "03"}\n```';
        HFC_ExtractRcDetailsAction.Request rq = new HFC_ExtractRcDetailsAction.Request();
        rq.opportunityId = oppId;
        Test.startTest();
        HFC_ExtractRcDetailsAction.Response rr = HFC_ExtractRcDetailsAction.extract(new List<HFC_ExtractRcDetailsAction.Request>{ rq })[0];
        Test.stopTest();

        System.assert(rr.success, rr.message);
        System.assertEquals('MH12AB1234', rr.registrationNumber);
        Opportunity o = opp();
        System.assertEquals('Verified', o.RC_Status__c);
        System.assertEquals('Complete', o.Document_Checklist_Status__c);
        System.assertEquals('RAHUL VERMA', o.RC_Owner_Name__c);
        System.assertEquals('03', o.RC_Manufacture_Month__c);
        System.assertEquals(2, [SELECT COUNT() FROM ContentDocument WHERE Title IN ('Aadhaar - ABCDE1234F', 'RC - ABCDE1234F')]);
    }

    @IsTest
    static void rc_notEligible_isRejected() {
        Id oppId = opp().Id;
        Id docId = addFile(oppId, 'selfie');
        HFC_DocAgentService.mockPromptResponse = '{"is_eligible": false, "eligibility_reason": "Not a vehicle document", '
            + '"owner_name": null, "registration_number": null, "vehicle_make": null, "vehicle_model": null, '
            + '"chassis_number": null, "engine_number": null, "manufacture_year": null, "manufacture_month": null}';
        HFC_ExtractRcDetailsAction.Request rq = new HFC_ExtractRcDetailsAction.Request();
        rq.opportunityId = oppId;
        rq.contentDocumentId = docId;
        HFC_ExtractRcDetailsAction.Response rr = HFC_ExtractRcDetailsAction.extract(new List<HFC_ExtractRcDetailsAction.Request>{ rq })[0];
        System.assert(!rr.success);
        System.assert(!rr.isEligible);
        System.assertEquals('Rejected', opp().RC_Status__c);
        System.assertEquals('selfie', [SELECT Title FROM ContentDocument WHERE Id = :docId].Title);
    }

    @IsTest
    static void noDocument_asksForUpload() {
        HFC_RecordAadhaarAction.Request a = new HFC_RecordAadhaarAction.Request();
        a.opportunityId = opp().Id;
        HFC_RecordAadhaarAction.Response ar = HFC_RecordAadhaarAction.record(new List<HFC_RecordAadhaarAction.Request>{ a })[0];
        System.assert(!ar.success);

        HFC_ExtractRcDetailsAction.Request rq = new HFC_ExtractRcDetailsAction.Request();
        rq.opportunityId = opp().Id;
        HFC_ExtractRcDetailsAction.Response rr = HFC_ExtractRcDetailsAction.extract(new List<HFC_ExtractRcDetailsAction.Request>{ rq })[0];
        System.assert(!rr.success);
    }

    @IsTest
    static void parseRc_handlesGarbage() {
        System.assert(!HFC_DocAgentService.parseRc(null).isEligible);
        System.assert(!HFC_DocAgentService.parseRc('no json here').isEligible);
        System.assert(!HFC_DocAgentService.parseRc('{not valid}').isEligible);
    }

    @IsTest
    static void explicitDocument_isLinkedToApplication() {
        Account other = new Account(Name = 'Elsewhere');
        insert other;
        Id docId = addFile(other.Id, 'aadhaar-scan');
        HFC_RecordAadhaarAction.Request a = new HFC_RecordAadhaarAction.Request();
        a.opportunityId = opp().Id;
        a.contentDocumentId = docId;
        HFC_RecordAadhaarAction.Response ar = HFC_RecordAadhaarAction.record(new List<HFC_RecordAadhaarAction.Request>{ a })[0];
        System.assert(ar.success, ar.message);
        System.assertEquals(1, [SELECT COUNT() FROM ContentDocumentLink WHERE ContentDocumentId = :docId AND LinkedEntityId = :opp().Id]);
    }
}
